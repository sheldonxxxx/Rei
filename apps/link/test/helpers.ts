import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeStreamFrame, encodeStreamFrame } from "@rei/protocol";
import { type WebSocket, WebSocketServer } from "ws";
import type { Ctx, Io } from "../src/commands.ts";
import { linkPaths, type Paths } from "../src/paths.ts";

const cleanups: (() => void | Promise<void>)[] = [];
export async function cleanup(): Promise<void> {
  for (const fn of cleanups.splice(0).reverse()) await fn();
}

/** A fresh home with XDG folders inside it, and the paths Rei Link uses there. */
export function tempPaths(): Paths {
  const home = mkdtempSync(join(tmpdir(), "rei-link-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  return linkPaths({ HOME: home, XDG_RUNTIME_DIR: join(home, "run") }, home);
}

export function testIo(answers: string[] = []): Io & { lines: string[]; errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return {
    lines,
    errors,
    out: (line) => lines.push(line),
    err: (line) => errors.push(line),
    ask: async () => answers.shift() ?? "",
    sleep: async () => {},
  };
}

export function testCtx(paths = tempPaths(), io = testIo()): Ctx & { io: ReturnType<typeof testIo> } {
  return { paths, io, version: "9.9.9" };
}

/** A fake Rei server's link endpoint: records what devices send and lets a test answer. */
export interface FakeLinkServer {
  origin: string;
  sockets: WebSocket[];
  received: unknown[];
  binaries: { stream: string; data: Buffer }[];
  requests: IncomingMessage[];
  next(type: string): Promise<Record<string, unknown>>;
  send(frame: unknown, socket?: WebSocket): void;
  sendStream(stream: string, data: Uint8Array, socket?: WebSocket): void;
  close(): Promise<void>;
}

export async function fakeLinkServer(
  options: { accept?: (req: IncomingMessage) => number | undefined; welcome?: boolean } = {},
): Promise<FakeLinkServer> {
  const server: Server = createServer((_req, res) => res.writeHead(404).end());
  const wss = new WebSocketServer({ noServer: true });
  const received: unknown[] = [];
  const binaries: { stream: string; data: Buffer }[] = [];
  const sockets: WebSocket[] = [];
  const requests: IncomingMessage[] = [];
  const waiters: { type: string; resolve: (frame: Record<string, unknown>) => void }[] = [];
  const seen = new Set<unknown>();
  server.on("upgrade", (req, socket, head) => {
    requests.push(req);
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.push(ws);
      const closeWith = options.accept?.(req);
      if (closeWith) {
        ws.close(closeWith, closeWith === 4401 ? "denied" : closeWith === 4410 ? "revoked" : "replaced");
        return;
      }
      ws.on("message", (data, isBinary) => {
        const bytes = data as Buffer;
        if (isBinary) {
          const frame = decodeStreamFrame(bytes);
          if (frame) binaries.push({ stream: frame.stream, data: Buffer.from(frame.data) });
          return;
        }
        const frame = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
        received.push(frame);
        if (frame.type === "hello" && options.welcome !== false)
          ws.send(
            JSON.stringify({ type: "welcome", deviceId: "dev_box", label: "box", limits: { transferBytes: 1024 } }),
          );
        const waiter = waiters.find((w) => w.type === frame.type);
        if (waiter) {
          waiters.splice(waiters.indexOf(waiter), 1);
          seen.add(frame);
          waiter.resolve(frame);
        }
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const last = () => sockets[sockets.length - 1];
  return {
    origin: `http://127.0.0.1:${port}`,
    sockets,
    received,
    binaries,
    requests,
    next: (type) =>
      new Promise((resolve) => {
        const ready = received.find((f) => (f as { type: string }).type === type && !seen.has(f));
        if (ready) {
          seen.add(ready);
          resolve(ready as Record<string, unknown>);
        } else waiters.push({ type, resolve });
      }),
    send: (frame, socket = last()) => socket?.send(JSON.stringify(frame)),
    sendStream: (stream, data, socket = last()) => socket?.send(encodeStreamFrame(stream, data)),
    close: async () => {
      for (const s of sockets) s.terminate();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export const until = async (check: () => boolean, ms = 5000): Promise<void> => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};

export function onCleanup(fn: () => void | Promise<void>): void {
  cleanups.push(fn);
}
