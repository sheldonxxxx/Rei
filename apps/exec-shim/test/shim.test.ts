import dgram from "node:dgram";
import net from "node:net";
import { nullLogger } from "@rei/logging";
import { afterEach, describe, expect, it } from "vitest";
import { createDnsAnswerer, FakeAddresses, TYPE_A } from "../src/fake-dns.ts";
import type { Endpoint } from "../src/proc.ts";
import { createConnectionHandler, listenDns, openTunnel, PROXY_UNREACHABLE, targetOf } from "../src/shim.ts";

const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

/** A stand-in egress proxy: records each CONNECT head, then answers as `mode` says. */
async function fakeProxy(mode: "echo" | "deny" | "hangup" | "silent" | "early-bytes") {
  const heads: string[] = [];
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    let buffered = "";
    const onData = (chunk: Buffer) => {
      buffered += chunk.toString("latin1");
      const end = buffered.indexOf("\r\n\r\n");
      if (end < 0) return;
      socket.off("data", onData);
      heads.push(buffered.slice(0, end));
      const rest = buffered.slice(end + 4);
      if (mode === "deny") {
        const body = "spike: this agent's sandbox network is Block.";
        socket.end(`HTTP/1.1 403 Forbidden\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
      } else if (mode === "hangup") socket.destroy();
      else if (mode === "silent") return;
      else {
        socket.write(`HTTP/1.1 200 Connection Established\r\n\r\n${mode === "early-bytes" ? "early|" : ""}`);
        if (rest) socket.write(rest);
        socket.pipe(socket);
      }
    };
    socket.on("data", onData);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => server.close());
  return { port: (server.address() as net.AddressInfo).port, heads };
}

/** A shim listener on loopback, where every connection stands for `name`. */
async function shimFor(options: {
  proxyPort: number;
  token?: string;
  name?: string;
  http?: boolean;
  proxyTimeoutMs?: number;
}) {
  const lookups: [Endpoint, Endpoint][] = [];
  let handle: (socket: net.Socket) => Promise<void> = async () => {};
  const server = net.createServer({ pauseOnConnect: true }, (s) => void handle(s));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => server.close());
  const port = (server.address() as net.AddressInfo).port;
  handle = createConnectionHandler({
    target: (address) => (address === "127.0.0.1" ? options.name : undefined),
    lookupToken: async (client, server) => {
      lookups.push([client, server]);
      return options.token;
    },
    connectProxy: () => net.connect(options.proxyPort, "127.0.0.1"),
    log: nullLogger,
    httpPorts: options.http ? [port] : [],
    ...(options.proxyTimeoutMs ? { proxyTimeoutMs: options.proxyTimeoutMs } : {}),
  });
  return { port, lookups };
}

/** Connects, writes `send`, and collects everything until the connection closes. */
function exchange(port: number, send: string, closeAfter?: string): Promise<{ data: string; local: number }> {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    let data = "";
    let local = 0;
    socket.on("connect", () => {
      local = socket.localPort ?? 0;
      socket.write(send);
    });
    socket.on("data", (c: Buffer) => {
      data += c.toString();
      if (closeAfter && data.includes(closeAfter)) socket.end();
    });
    socket.on("error", () => {});
    socket.on("close", () => resolve({ data, local }));
  });
}

describe("targetOf", () => {
  const pool = new FakeAddresses();
  const fake = pool.addressFor("example.com");
  it("names a fake address's host and passes any other outside IPv4 address on as itself", () => {
    expect(targetOf(fake, pool)).toBe("example.com");
    expect(targetOf(`::ffff:${fake}`, pool)).toBe("example.com");
    expect(targetOf("1.1.1.1", pool)).toBe("1.1.1.1");
    expect(targetOf("10.89.231.10", pool)).toBe("10.89.231.10"); // egress refuses the stack's networks
  });
  it("refuses fake addresses it never gave out, loopback, exec's own addresses and IPv6", () => {
    expect(targetOf("198.18.9.9", pool)).toBeUndefined();
    expect(targetOf("127.0.0.1", pool)).toBeUndefined();
    expect(targetOf("192.168.5.2", pool, new Set(["192.168.5.2"]))).toBeUndefined();
    expect(targetOf("2606:4700::1111", pool)).toBeUndefined();
    expect(targetOf("", pool)).toBeUndefined();
  });
});

describe("the connection handler", () => {
  it("tunnels to name:port through the proxy with the connecting process's token", async () => {
    const proxy = await fakeProxy("echo");
    const shim = await shimFor({ proxyPort: proxy.port, token: "run1.secret", name: "example.com" });
    const { data, local } = await exchange(shim.port, "hello before the tunnel", "tunnel");
    expect(data).toBe("hello before the tunnel");
    const head = proxy.heads[0]!;
    expect(head.split("\r\n")[0]).toBe(`CONNECT example.com:${shim.port} HTTP/1.1`);
    expect(head).toContain(`Proxy-Authorization: Basic ${Buffer.from("run:run1.secret").toString("base64")}`);
    expect(shim.lookups[0]).toEqual([
      { address: "127.0.0.1", port: local },
      { address: "127.0.0.1", port: shim.port },
    ]);
  });

  it("passes on bytes the proxy sent right after its answer", async () => {
    const proxy = await fakeProxy("early-bytes");
    const shim = await shimFor({ proxyPort: proxy.port, token: "t", name: "example.com" });
    expect((await exchange(shim.port, "ping", "ping")).data).toBe("early|ping");
  });

  it("closes a connection with no token without asking the proxy", async () => {
    const proxy = await fakeProxy("echo");
    const shim = await shimFor({ proxyPort: proxy.port, name: "example.com" });
    expect((await exchange(shim.port, "GET / HTTP/1.1\r\n\r\n")).data).toBe("");
    expect(proxy.heads).toEqual([]);
  });

  it("closes a connection whose address is not a destination", async () => {
    const proxy = await fakeProxy("echo");
    const shim = await shimFor({ proxyPort: proxy.port, token: "t" });
    expect((await exchange(shim.port, "x")).data).toBe("");
    expect(shim.lookups).toEqual([]);
    expect(proxy.heads).toEqual([]);
  });

  it("passes the proxy's refusal on to a plain-HTTP client and closes a TLS one", async () => {
    const proxy = await fakeProxy("deny");
    const http = await shimFor({ proxyPort: proxy.port, token: "t", name: "example.com", http: true });
    const tls = await shimFor({ proxyPort: proxy.port, token: "t", name: "example.com", http: false });
    const viaHttp = await exchange(http.port, "GET / HTTP/1.1\r\n\r\n");
    expect(viaHttp.data).toMatch(/^HTTP\/1\.1 403 Forbidden\r\n/);
    expect(viaHttp.data).toContain("sandbox network is Block.");
    expect((await exchange(tls.port, "\x16\x03\x01")).data).toBe("");
  });

  it("tells a plain-HTTP client when the proxy cannot be reached", async () => {
    const closed = net.createServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
    const port = (closed.address() as net.AddressInfo).port;
    await new Promise<void>((r) => closed.close(() => r()));
    const shim = await shimFor({ proxyPort: port, token: "t", name: "example.com", http: true });
    const { data } = await exchange(shim.port, "GET / HTTP/1.1\r\n\r\n");
    expect(data).toMatch(/^HTTP\/1\.1 502 Bad Gateway\r\n/);
    expect(data).toContain(PROXY_UNREACHABLE);
  });

  it("closes the client when the proxy hangs up or never answers", async () => {
    const hangup = await fakeProxy("hangup");
    const silent = await fakeProxy("silent");
    const a = await shimFor({ proxyPort: hangup.port, token: "t", name: "example.com" });
    const b = await shimFor({ proxyPort: silent.port, token: "t", name: "example.com", proxyTimeoutMs: 200 });
    expect((await exchange(a.port, "x")).data).toBe("");
    expect((await exchange(b.port, "x")).data).toBe("");
  });
});

describe("openTunnel", () => {
  it("reports a refusal with the proxy's whole answer", async () => {
    const proxy = await fakeProxy("deny");
    const result = await openTunnel({
      connect: () => net.connect(proxy.port, "127.0.0.1"),
      host: "example.com",
      port: 443,
      token: "t",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
      expect(result.reply.toString()).toContain("sandbox network is Block.");
    }
  });

  it("gives up on an answer whose head never ends", async () => {
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", () => socket.write(`HTTP/1.1 200 OK\r\n${"X-Pad: y\r\n".repeat(2000)}`));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    closers.push(() => server.close());
    const result = await openTunnel({
      connect: () => net.connect((server.address() as net.AddressInfo).port, "127.0.0.1"),
      host: "example.com",
      port: 443,
      token: "t",
    });
    expect(result).toMatchObject({ ok: false, status: 502 });
  });
});

describe("listenDns", () => {
  it("answers over UDP and over TCP", async () => {
    const answer = createDnsAnswerer({
      addresses: new FakeAddresses(),
      proxyHost: "egress",
      proxyAddress: async () => "10.0.0.3",
    });
    const { udp, tcp } = await listenDns(answer, "127.0.0.1", 0, nullLogger);
    closers.push(() => {
      udp.close();
      tcp.close();
    });
    const q = Buffer.from("abcd01000001000000000000076578616d706c6503636f6d0000010001", "hex"); // example.com A
    const client = dgram.createSocket("udp4");
    closers.push(() => client.close());
    const viaUdp = await new Promise<Buffer>((resolve) => {
      client.once("message", resolve);
      client.send(q, udp.address().port, "127.0.0.1");
    });
    expect(viaUdp.readUInt16BE(0)).toBe(0xabcd);
    expect([...viaUdp.subarray(viaUdp.length - 4)].join(".")).toBe("198.18.0.1");
    const viaTcp = await new Promise<Buffer>((resolve) => {
      const socket = net.connect((tcp.address() as net.AddressInfo).port, "127.0.0.1");
      let buffered = Buffer.alloc(0);
      socket.on("data", (c: Buffer) => {
        buffered = Buffer.concat([buffered, c]);
        // two queries in one write, two answers back
        if (buffered.length >= 2 && buffered.length >= 2 + buffered.readUInt16BE(0) + 2) {
          const first = buffered.subarray(2, 2 + buffered.readUInt16BE(0));
          socket.end();
          resolve(first);
        }
      });
      const prefix = Buffer.alloc(2);
      prefix.writeUInt16BE(q.length, 0);
      socket.write(Buffer.concat([prefix, q, prefix, q]));
    });
    expect(viaTcp.readUInt16BE(6)).toBe(1);
    expect(viaTcp.readUInt16BE(viaTcp.length - 14)).toBe(TYPE_A);
  });
});
