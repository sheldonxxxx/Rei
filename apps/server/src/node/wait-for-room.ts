// A start on a full disk. Opening the databases and catching up on unfinished work need to write, so with no room the
// start would fail, and the container would restart into the same failure for as long as the disk stays full. Instead
// Rei waits, says why at its own address, and starts by itself once there is room.
import { closeSync, fsyncSync, mkdirSync, openSync, rmSync, writeSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { DISK_FULL, isDiskFull } from "../util/disk-full.ts";
import type { Logger } from "../util/log.ts";

/** Room to open the databases, replay what a crash left in their logs, and write the first records. */
export const START_ROOM_BYTES = 8 * 1024 * 1024;
const POLL_MS = 5_000;
const MESSAGE =
  "The disk Rei uses is full, so Rei can't start yet. Free some space on the server; Rei starts by itself within a few seconds.";

/** Whether `bytes` can really be written in `dir`: a quota or a reserved share is not in the free space a disk reports. */
export function hasRoom(dir: string, bytes = START_ROOM_BYTES): boolean {
  const path = join(dir, ".room-check");
  let fd: number | undefined;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    fd = openSync(path, "w", 0o600);
    const chunk = new Uint8Array(1024 * 1024);
    for (let left = bytes; left > 0; ) left -= writeSync(fd, chunk, 0, Math.min(left, chunk.length));
    fsyncSync(fd);
    return true;
  } catch (error) {
    // Anything else (no permission, a missing mount) is for the start itself to report.
    return !isDiskFull(error);
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(path, { force: true });
  }
}

const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="refresh" content="10"><title>Rei: the disk is full</title></head>
<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:20vh auto;padding:0 1rem;color-scheme:light dark"><h1>The disk is full</h1><p>${MESSAGE}</p></body></html>
`;

/** Answers every request with the reason; 503, so the container's health check says something is wrong. */
function explain(): Server {
  return createServer((req, res) => {
    const api = (req.url ?? "").startsWith("/api/");
    res.writeHead(503, {
      "content-type": api ? "application/json" : "text/html; charset=utf-8",
      "cache-control": "no-store",
      "retry-after": "10",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
    });
    res.end(api ? JSON.stringify({ error: { code: DISK_FULL, message: MESSAGE } }) : page);
  });
}

export interface RoomOptions {
  dataDir: string;
  host: string;
  port: number;
  log: Logger;
  /** Tests: the check and how often it runs. */
  check?: () => boolean;
  pollMs?: number;
}

/** Resolves at once when there is room; otherwise explains at Rei's address until there is. */
export async function waitForRoom(options: RoomOptions): Promise<void> {
  const check = options.check ?? (() => hasRoom(options.dataDir));
  if (check()) return;
  options.log.error("server.waiting_for_disk", { needBytes: START_ROOM_BYTES });
  const server = explain();
  // Without an address to answer at, waiting still beats failing over and over.
  server.on("error", (error: NodeJS.ErrnoException) =>
    options.log.warn("server.wait_not_listening", { errorCode: error.code ?? "unknown" }),
  );
  server.listen(options.port, options.host);
  await new Promise<void>((resolve) => {
    const timer = setInterval(() => {
      if (!check()) return;
      clearInterval(timer);
      resolve();
    }, options.pollMs ?? POLL_MS);
  });
  if (server.listening)
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  options.log.info("server.disk_has_room");
}
