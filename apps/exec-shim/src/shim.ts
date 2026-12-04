// The shim's listeners (ADR 0025). A sandbox connection on port 80 or 443 to an outside IPv4 address (a fake one standing
// for a name, or a literal one) is turned into the egress proxy's own protocol: an authenticated CONNECT name:port (or
// ip:port) with the connecting process's run token, then bytes both ways.
// The shim decides nothing: the proxy and the control plane decide as they do for a program that uses the proxy variables.
import dgram from "node:dgram";
import net from "node:net";
import type { Logger } from "@rei/logging";
import { type FakeAddresses, isFakeAddress } from "./fake-dns.ts";
import type { TokenLookup } from "./proc.ts";

const MAX_HEAD_BYTES = 16 * 1024;
const MAX_REPLY_BYTES = 64 * 1024;

export type TunnelResult =
  | { ok: true; socket: net.Socket; head: Buffer }
  | { ok: false; status: number /** The proxy's whole answer, for a client that speaks HTTP. */; reply: Buffer };

const synthetic = (status: number, text: string, message: string): Buffer =>
  Buffer.from(
    `HTTP/1.1 ${status} ${text}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(message)}\r\nConnection: close\r\n\r\n${message}`,
  );
export const PROXY_UNREACHABLE = "The sandbox's network proxy is not reachable.";

/** Opens `CONNECT host:port` through the proxy with the run's token. */
export function openTunnel(options: {
  connect: () => net.Socket;
  host: string;
  port: number;
  token: string;
  timeoutMs?: number;
}): Promise<TunnelResult> {
  const { host, port, token } = options;
  return new Promise((resolve) => {
    const socket = options.connect();
    let buffered = Buffer.alloc(0);
    let status: number | undefined;
    let settled = false;
    const finish = (result: TunnelResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners("data");
      // Paused until the caller pipes it, so no byte after the proxy's answer is lost.
      if (result.ok) socket.pause();
      else socket.destroy();
      resolve(result);
    };
    const failed = () =>
      finish(
        status === undefined
          ? { ok: false, status: 502, reply: synthetic(502, "Bad Gateway", PROXY_UNREACHABLE) }
          : { ok: false, status, reply: buffered },
      );
    const timer = setTimeout(failed, options.timeoutMs ?? 20_000);
    socket.on("error", failed);
    socket.on("close", failed);
    socket.on("end", failed);
    socket.on("connect", () => {
      const auth = Buffer.from(`run:${token}`).toString("base64");
      socket.write(
        `CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`,
      );
    });
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (status === undefined) {
        const end = buffered.indexOf("\r\n\r\n");
        if (end < 0) {
          if (buffered.length > MAX_HEAD_BYTES) failed();
          return;
        }
        const match = /^HTTP\/1\.[01] (\d{3})/.exec(buffered.toString("latin1", 0, end));
        status = match ? Number(match[1]) : 502;
        if (status === 200) {
          socket.removeListener("error", failed);
          socket.removeListener("close", failed);
          socket.removeListener("end", failed);
          finish({ ok: true, socket, head: buffered.subarray(end + 4) });
          return;
        }
      }
      // A refusal: keep the proxy's answer (it ends the connection after it) for a client that speaks HTTP.
      if (buffered.length > MAX_REPLY_BYTES) failed();
    });
  });
}

/**
 * The CONNECT host a sandbox connection to `address` asks for: the name behind a fake address, or the address itself for
 * any other IPv4 address (a program that connected to an IP without resolving a name), decided by egress like any IP
 * host. Undefined for a fake address this shim never gave out (it restarted since), loopback, exec's own addresses (a
 * connection from another container on exec-net) and anything that is not IPv4.
 */
export function targetOf(
  address: string,
  addresses: Pick<FakeAddresses, "nameFor">,
  own: ReadonlySet<string> = new Set(),
): string | undefined {
  const plain = address.replace(/^::ffff:/i, "");
  if (isFakeAddress(plain)) return addresses.nameFor(plain);
  if (!net.isIPv4(plain) || plain.startsWith("127.") || own.has(plain)) return undefined;
  return plain;
}

export interface ShimOptions {
  /** The CONNECT host for the address a connection was made to, or undefined to refuse it (see targetOf). */
  target: (address: string) => string | undefined;
  lookupToken: TokenLookup;
  /** Opens a connection to the egress proxy. */
  connectProxy: () => net.Socket;
  log: Logger;
  /** Ports whose clients speak plain HTTP, so a refusal is passed on as the proxy's HTTP answer (default [80]). */
  httpPorts?: readonly number[];
  proxyTimeoutMs?: number;
  idleTimeoutMs?: number;
}

/** Handles one accepted sandbox connection, from the address it was made to until both sides close. */
export function createConnectionHandler(options: ShimOptions): (client: net.Socket) => Promise<void> {
  const { target, lookupToken, connectProxy, log } = options;
  const httpPorts = options.httpPorts ?? [80];
  const idleTimeoutMs = options.idleTimeoutMs ?? 600_000;
  return async (client) => {
    client.pause();
    client.on("error", () => {});
    const started = Date.now();
    const local = { address: client.localAddress ?? "", port: client.localPort ?? 0 };
    const remote = { address: client.remoteAddress ?? "", port: client.remotePort ?? 0 };
    const refuse = (reason: string, fields: Record<string, string | number | undefined> = {}) => {
      log.info("shim.refuse", { port: local.port, reason, ...fields, durationMs: Date.now() - started });
    };
    const host = target(local.address);
    if (!host) {
      refuse("unknown_address");
      client.destroy();
      return;
    }
    const token = await lookupToken(remote, local).catch(() => undefined);
    if (!token) {
      refuse("no_token", { host });
      client.destroy();
      return;
    }
    if (client.destroyed) return;
    const tunnel = await openTunnel({
      connect: connectProxy,
      host,
      port: local.port,
      token,
      ...(options.proxyTimeoutMs !== undefined ? { timeoutMs: options.proxyTimeoutMs } : {}),
    });
    if (!tunnel.ok) {
      refuse("proxy", { host, status: tunnel.status });
      if (httpPorts.includes(local.port) && tunnel.reply.length > 0) client.end(tunnel.reply);
      else client.destroy();
      return;
    }
    const upstream = tunnel.socket;
    if (client.destroyed) {
      upstream.destroy();
      return;
    }
    let bytesUp = 0;
    let bytesDown = 0;
    client.on("data", (chunk: Buffer) => (bytesUp += chunk.length));
    upstream.on("data", (chunk: Buffer) => (bytesDown += chunk.length));
    upstream.on("error", () => {});
    client.setTimeout(idleTimeoutMs, () => client.destroy());
    upstream.setTimeout(idleTimeoutMs, () => upstream.destroy());
    if (tunnel.head.length > 0) {
      bytesDown += tunnel.head.length;
      client.write(tunnel.head);
    }
    upstream.pipe(client);
    client.pipe(upstream);
    client.resume();
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      client.destroy();
      upstream.destroy();
      log.debug("shim.tunnel", { host, port: local.port, bytesUp, bytesDown, durationMs: Date.now() - started });
    };
    client.once("close", finish);
    upstream.once("close", finish);
  };
}

/** DNS over UDP and TCP (RFC 1035 length-prefixed messages) on one address, with one answerer for both. */
export function listenDns(
  answer: (message: Buffer) => Promise<Buffer | null>,
  host: string,
  port: number,
  log: Logger,
): Promise<{ udp: dgram.Socket; tcp: net.Server }> {
  const udp = dgram.createSocket(net.isIPv6(host) ? "udp6" : "udp4");
  udp.on("message", (message, peer) => {
    answer(message)
      .then((reply) => {
        if (reply) udp.send(reply, peer.port, peer.address);
      })
      .catch(() => log.warn("shim.dns_error", { transport: "udp" }));
  });
  const tcp = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.setTimeout(10_000, () => socket.destroy());
    let buffered = Buffer.alloc(0);
    let queue = Promise.resolve();
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 2) {
        const length = buffered.readUInt16BE(0);
        if (buffered.length < 2 + length) break;
        const message = buffered.subarray(2, 2 + length);
        buffered = buffered.subarray(2 + length);
        queue = queue
          .then(() => answer(message))
          .then((reply) => {
            if (!reply) return;
            const prefix = Buffer.alloc(2);
            prefix.writeUInt16BE(reply.length, 0);
            socket.write(Buffer.concat([prefix, reply]));
          })
          .catch(() => log.warn("shim.dns_error", { transport: "tcp" }));
      }
    });
  });
  return new Promise((resolve, reject) => {
    udp.once("error", reject);
    udp.bind(port, host, () => {
      tcp.once("error", reject);
      tcp.listen(port, host, () => resolve({ udp, tcp }));
    });
  });
}
