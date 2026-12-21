// The control socket (spec §4.2): `rei-link` commands talk to the running service over a Unix socket in a private
// folder of $XDG_RUNTIME_DIR, one JSON request and one JSON answer per line. Only this user can reach the folder.
import { existsSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { dirname } from "node:path";
import { ensurePrivateDir } from "./files.ts";

export interface ControlRequest {
  op: string;
  [key: string]: unknown;
}
export type ControlAnswer = { ok: true; [key: string]: unknown } | { ok: false; error: string };
export type ControlHandler = (request: ControlRequest) => Promise<ControlAnswer> | ControlAnswer;

const MAX_LINE = 64 * 1024;

export function serveControl(path: string, handle: ControlHandler): Promise<Server> {
  ensurePrivateDir(dirname(path));
  if (existsSync(path)) rmSync(path, { force: true });
  const server = createServer((socket) => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_LINE) return socket.destroy();
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      const line = buffer.slice(0, end);
      buffer = "";
      void (async () => {
        let answer: ControlAnswer;
        try {
          const request = JSON.parse(line) as ControlRequest;
          answer =
            request && typeof request.op === "string"
              ? await handle(request)
              : { ok: false, error: "Not a control request." };
        } catch (error) {
          answer = { ok: false, error: (error as Error).message };
        }
        socket.end(`${JSON.stringify(answer)}\n`);
      })();
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}

/** Asks the running service; undefined when it is not running. */
export function askControl(
  path: string,
  request: ControlRequest,
  timeoutMs = 15 * 60_000,
): Promise<ControlAnswer | undefined> {
  return new Promise((resolve, reject) => {
    if (!existsSync(path)) return resolve(undefined);
    const socket = createConnection(path);
    let buffer = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("The Rei Link service did not answer."));
    }, timeoutMs);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
    });
    socket.on("end", () => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(buffer) as ControlAnswer);
      } catch {
        reject(new Error("The Rei Link service sent an answer that does not parse."));
      }
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (error.code === "ENOENT" || error.code === "ECONNREFUSED") resolve(undefined);
      else reject(error);
    });
  });
}
