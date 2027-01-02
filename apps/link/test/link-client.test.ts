import { nullLogger } from "@rei/logging";
import { NO_OFFERS } from "@rei/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { LinkCallError, LinkClient } from "../src/link-client.ts";
import { cleanup, fakeLinkServer, onCleanup, until } from "./helpers.ts";

afterEach(cleanup);

const offers = (n: number) => ({ ...NO_OFFERS, mcp: [{ key: `m${n}`, name: "M", fingerprint: "0".repeat(64) }] });

function client(extra: Partial<ConstructorParameters<typeof LinkClient>[0]> = {}) {
  const link = new LinkClient({ version: "1.0.0", log: nullLogger, backoff: () => 20, replacedDelayMs: 50, ...extra });
  onCleanup(() => link.close());
  return link;
}

describe("link client", () => {
  it("says hello with its kind and offers, and is lending after the welcome", async () => {
    const server = await fakeLinkServer();
    onCleanup(server.close);
    const link = client();
    link.set({ origin: server.origin, token: "tok_1234567890abcdefghij" }, offers(1));
    const hello = await server.next("hello");
    expect(hello).toMatchObject({ protocol: 1, client: { kind: "linux", version: "1.0.0" }, offers: offers(1) });
    expect(server.requests[0]?.headers.authorization).toBe("Bearer tok_1234567890abcdefghij");
    expect(server.requests[0]?.headers.origin).toBeUndefined();
    await until(() => link.state === "lending");
    expect(link.label).toBe("box");
    expect(link.transferBytes).toBe(1024);

    link.set({ origin: server.origin, token: "tok_1234567890abcdefghij" }, offers(2));
    expect(await server.next("offers")).toMatchObject({ offers: offers(2) });
  });

  it("sends offers that changed between its hello and the welcome once welcomed", async () => {
    const server = await fakeLinkServer({ welcome: false });
    onCleanup(server.close);
    const link = client();
    link.set({ origin: server.origin, token: "tok_1234567890abcdefghij" }, offers(1));
    expect(await server.next("hello")).toMatchObject({ offers: offers(1) });
    // A folder or MCP server is added while the server has not answered yet.
    link.set({ origin: server.origin, token: "tok_1234567890abcdefghij" }, offers(2));
    server.send({ type: "welcome", deviceId: "dev_box", label: "box", limits: { transferBytes: 1024 } });
    expect(await server.next("offers")).toMatchObject({ offers: offers(2) });
    expect(server.sockets).toHaveLength(1);
  });

  it("sends no offers after the welcome when they did not change since its hello", async () => {
    const server = await fakeLinkServer();
    onCleanup(server.close);
    const link = client();
    link.set({ origin: server.origin, token: "tok_1234567890abcdefghij" }, offers(1));
    await until(() => link.state === "lending");
    link.set({ origin: server.origin, token: "tok_1234567890abcdefghij" }, offers(1));
    link.set({ origin: server.origin, token: "tok_1234567890abcdefghij" }, offers(3));
    expect(await server.next("offers")).toMatchObject({ offers: offers(3) });
    expect(server.received.filter((f) => (f as { type: string }).type === "offers")).toHaveLength(1);
  });

  it("answers calls, reports errors in the agent's words, and cancels", async () => {
    const server = await fakeLinkServer();
    onCleanup(server.close);
    const link = client();
    let aborted = false;
    link.handle("env", async (_channel, method, params, signal) => {
      if (method === "fail") throw new LinkCallError("refused", "Outside the added folders.");
      if (method === "hang")
        return new Promise((_, reject) =>
          signal.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          }),
        );
      return { echo: params };
    });
    link.set({ origin: server.origin, token: "tok_1234567890abcdefghij" }, NO_OFFERS);
    await until(() => link.state === "lending");

    server.send({ type: "call", id: "c1", channel: "env", method: "open", params: { a: 1 }, deadlineMs: 1000 });
    expect(await server.next("result")).toEqual({ type: "result", id: "c1", result: { echo: { a: 1 } } });
    server.send({ type: "call", id: "c2", channel: "env", method: "fail", params: {}, deadlineMs: 1000 });
    expect(await server.next("error")).toEqual({
      type: "error",
      id: "c2",
      code: "refused",
      message: "Outside the added folders.",
    });
    server.send({ type: "call", id: "c3", channel: "mcp:files", method: "open", params: {}, deadlineMs: 1000 });
    expect(await server.next("error")).toMatchObject({ id: "c3", code: "unavailable" });

    server.send({ type: "call", id: "c4", channel: "env", method: "hang", params: {}, deadlineMs: 1000 });
    await until(() => link.busy === 1);
    server.send({ type: "cancel", id: "c4" });
    await until(() => aborted && link.busy === 0);
    // An invalid frame is ignored.
    server.send({ type: "call", id: 5 });
  });

  it("carries byte streams both ways and ends them when the link drops", async () => {
    const server = await fakeLinkServer();
    onCleanup(server.close);
    const link = client();
    const got: string[] = [];
    let closed = 0;
    const id = "0123456789abcdef0123456789abcdef";
    link.handle("env", async () => {
      link.openStream(id, { onData: (d) => got.push(Buffer.from(d).toString()), onClose: () => closed++ });
      return {};
    });
    link.set({ origin: server.origin, token: "tok_1234567890abcdefghij" }, NO_OFFERS);
    await until(() => link.state === "lending");
    server.send({ type: "call", id: "o", channel: "env", method: "open", params: { stream: id }, deadlineMs: 1000 });
    await server.next("result");
    server.sendStream(id, Buffer.from("ping"));
    await until(() => got.length === 1);
    link.send(id, Buffer.from("pong"));
    await until(() => server.binaries.length === 1);
    expect(server.binaries[0]).toMatchObject({ stream: id });
    expect(server.binaries[0]?.data.toString()).toBe("pong");
    server.sendStream(id, new Uint8Array());
    await until(() => closed === 1);

    link.openStream(id, { onData: () => {}, onClose: () => closed++ });
    server.sockets[0]?.terminate();
    await until(() => closed === 2);
  });

  it("reconnects after a drop, waits after being replaced, and stops when signed out", async () => {
    let close: number | undefined;
    const server = await fakeLinkServer({ accept: () => close });
    onCleanup(server.close);
    let signedOut: string | undefined;
    const link = client({ onSignedOut: (why) => (signedOut = why) });
    link.set({ origin: server.origin, token: "tok_1234567890abcdefghij" }, NO_OFFERS);
    await until(() => link.state === "lending");
    server.sockets[0]?.terminate();
    await until(() => server.sockets.length === 2 && link.state === "lending");

    close = 4409;
    server.sockets[1]?.close(4409, "replaced");
    await until(() => link.problem?.includes("Another copy") === true);
    await until(() => server.sockets.length >= 3);

    close = 4410;
    await until(() => link.state === "signed_out");
    expect(signedOut).toBe("revoked");
    const count = server.sockets.length;
    await new Promise((r) => setTimeout(r, 150));
    expect(server.sockets.length).toBe(count);
  });

  it("opens no extra connection when a stream that ends with the link offers again", async () => {
    let close: number | undefined;
    const server = await fakeLinkServer({ accept: () => close });
    onCleanup(server.close);
    const link = client({ replacedDelayMs: 200 });
    const target = (token: string) => ({ origin: server.origin, token });
    link.set(target("tok_1234567890abcdefghij"), offers(1));
    const lend = () =>
      link.openStream("a".repeat(32), { onData: () => {}, onClose: () => link.set(target(current), offers(2)) });
    let current = "tok_1234567890abcdefghij";
    await until(() => link.state === "lending");
    lend();
    // A new sign-in: one new connection, and it carries the new offers.
    current = "tok_abcdefghij1234567890";
    link.set(target(current), offers(1));
    await until(() => link.state === "lending" && server.sockets.length > 1);
    await new Promise((r) => setTimeout(r, 50));
    expect(server.requests.map((r) => r.headers.authorization)).toEqual([
      "Bearer tok_1234567890abcdefghij",
      `Bearer ${current}`,
    ]);
    // Replaced by another copy: it waits before it takes the link back.
    lend();
    close = 4409;
    server.sockets[1]?.close(4409, "replaced");
    await until(() => link.problem?.includes("Another copy") === true);
    await new Promise((r) => setTimeout(r, 50));
    expect(server.sockets).toHaveLength(2);
  });

  it("sends a file after its event, checked by size and hash", async () => {
    const { writeFileSync, mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { createHash } = await import("node:crypto");
    const dir = mkdtempSync(join(tmpdir(), "rei-link-file-"));
    const path = join(dir, "a.bin");
    const bytes = Buffer.alloc(3 * 1024 * 1024 + 7, 7);
    writeFileSync(path, bytes);
    const server = await fakeLinkServer();
    onCleanup(server.close);
    const link = client();
    link.set({ origin: server.origin, token: "tok_1234567890abcdefghij" }, NO_OFFERS);
    await until(() => link.state === "lending");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    await link.sendFileEvent("browser", { kind: "download" }, { path, size: bytes.length, sha256 });
    const event = await server.next("event");
    const stream = (event.transfer as { stream: string }).stream;
    expect(event.transfer).toMatchObject({ size: bytes.length, sha256 });
    await until(() => server.binaries.some((b) => b.stream === stream && b.data.length === 0));
    const body = Buffer.concat(server.binaries.filter((b) => b.stream === stream).map((b) => b.data));
    expect(body.equals(bytes)).toBe(true);
  });

  it("terminates and reconnects when no ping or frame arrives within deadMs", async () => {
    const server = await fakeLinkServer();
    onCleanup(server.close);
    const link = client({ pingMs: 30, deadMs: 90 });
    link.set({ origin: server.origin, token: "tok_1234567890abcdefghij" }, NO_OFFERS);
    await until(() => link.state === "lending");
    // Suppress automatic pong responses on the first connection so the watchdog treats it as dead.
    const first = server.sockets[0]!;
    (first as unknown as { pong: () => void }).pong = () => {};
    const origEmit = first.emit.bind(first);
    first.emit = ((event: string | symbol, ...args: unknown[]) => {
      if (event === "ping") return false;
      return origEmit(event, ...args);
    }) as typeof first.emit;
    await until(() => server.sockets.length >= 2 && link.state === "lending", 2_000);
  });

  it("ignores send and closeStream calls safely after the socket closes", async () => {
    const server = await fakeLinkServer();
    onCleanup(server.close);
    const link = client();
    let closed = 0;
    const id = "0123456789abcdef0123456789abcdef";
    link.set({ origin: server.origin, token: "tok_1234567890abcdefghij" }, NO_OFFERS);
    await until(() => link.state === "lending");
    link.openStream(id, { onData: () => {}, onClose: () => closed++ });
    link.close();
    expect(() => link.send(id, Buffer.from("late"))).not.toThrow();
    expect(() => link.closeStream(id)).not.toThrow();
    expect(link.bufferedAmount).toBe(0);
    expect(closed).toBe(1);
  });
});
