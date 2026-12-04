// The exec shim process: `node src/main.ts`, inside exec's network and process namespaces (ADR 0025). Environment:
// SHIM_PROXY (egress:3128): the egress proxy, as the sandbox's proxy variables name it.
// SHIM_PORTS (80,443): the ports accepted; any other port to an outside address is refused by the kernel.
// SHIM_PROC (/proc): the procfs of exec's process namespace.
// REI_LOG_LEVEL (info): debug adds one line per finished tunnel.
// It refuses to start as root, with any capability beyond SYS_PTRACE, DAC_READ_SEARCH and NET_BIND_SERVICE, or without them.
import dns from "node:dns/promises";
import { readFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import { createLogger, parseLogLevel } from "@rei/logging";
import { privilegeProblem } from "./capabilities.ts";
import { createDnsAnswerer, FAKE_NETWORK, FakeAddresses } from "./fake-dns.ts";
import { procTokenLookup } from "./proc.ts";
import { createConnectionHandler, listenDns, targetOf } from "./shim.ts";

function hostPort(name: string, fallback: string): { host: string; port: number } {
  const value = process.env[name] || fallback;
  const at = value.lastIndexOf(":");
  const port = Number(value.slice(at + 1));
  if (at < 1 || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${name} must be host:port`);
  return { host: value.slice(0, at), port };
}

const log = createLogger({ service: "exec-shim", level: parseLogLevel(process.env.REI_LOG_LEVEL) });
{
  // Inside exec's namespaces this process must be its own uid with exactly its three capabilities (capabilities.ts).
  const problem = privilegeProblem(readFileSync("/proc/self/status", "utf8"));
  if (problem) {
    log.error("shim.privileges", { reason: problem });
    process.exit(1);
  }
}
const proxy = hostPort("SHIM_PROXY", "egress:3128");
/** Where start.sh steers the sandbox's DNS (127.0.0.11:53 from anyone but the shim's uid). */
const dnsAt = { host: "127.0.0.1", port: 53 };
const ports = (process.env.SHIM_PORTS || "80,443").split(",").map((p) => Number(p.trim()));
if (!ports.every((p) => Number.isInteger(p) && p > 0 && p < 65536)) throw new Error("SHIM_PORTS must be port numbers");

/** The resolver's search domains: a short name may reach us with one appended. */
function searchDomains(): string[] {
  try {
    const text = readFileSync("/etc/resolv.conf", "utf8");
    return text
      .split("\n")
      .filter((line) => /^\s*(search|domain)\s/.test(line))
      .flatMap((line) => line.trim().split(/\s+/).slice(1))
      .map((d) => d.toLowerCase().replace(/\.$/, ""))
      .filter((d) => d !== "");
  } catch {
    return [];
  }
}

// The shim's own lookups are not steered (start.sh leaves its uid out), so this asks Docker's resolver.
let cached: { address: string; at: number } | undefined;
async function proxyAddress(): Promise<string | undefined> {
  if (cached && Date.now() - cached.at < 30_000) return cached.address;
  try {
    const { address } = await dns.lookup(proxy.host, { family: 4 });
    cached = { address, at: Date.now() };
    return address;
  } catch {
    return cached?.address;
  }
}

const addresses = new FakeAddresses();
/** exec's own addresses: a connection to one comes from another container on exec-net, never from a sandbox program. */
const ownAddresses = () =>
  new Set(
    Object.values(os.networkInterfaces())
      .flat()
      .flatMap((a) => (a ? [a.address] : [])),
  );
const handle = createConnectionHandler({
  lookupToken: procTokenLookup(process.env.SHIM_PROC || "/proc"),
  target: (address) => targetOf(address, addresses, ownAddresses()),
  connectProxy: () => net.connect(proxy.port, proxy.host),
  log,
});
for (const port of ports) {
  const server = net.createServer({ pauseOnConnect: true }, (socket) => void handle(socket));
  server.maxConnections = 1024;
  server.listen(port, "0.0.0.0", () => log.info("shim.listening", { port, fake: FAKE_NETWORK }));
}
const answer = createDnsAnswerer({ addresses, proxyHost: proxy.host, proxyAddress, search: searchDomains() });
await listenDns(answer, dnsAt.host, dnsAt.port, log);
log.info("shim.dns_listening", { host: dnsAt.host, port: dnsAt.port });

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    log.info("shim.stopping", { signal });
    process.exit(0);
  });
}
