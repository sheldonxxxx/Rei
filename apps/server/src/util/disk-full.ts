// A full disk: how to recognize it whatever wrapped it, and what a client is told. A write that fails for lack of space
// has changed nothing (SQLite rolls it back), so it fails that one step and never the process.
import { HttpError } from "./errors.ts";
import { classifyError, type Logger } from "./log.ts";

const SQLITE_FULL = 13;
const NO_SPACE_CODES = new Set(["ENOSPC", "EDQUOT"]);

/** Whether an error, or anything that caused it, is a write that found no room. */
export function isDiskFull(error: unknown, depth = 0): boolean {
  if (typeof error !== "object" || error === null || depth > 8) return false;
  const e = error as { errcode?: unknown; code?: unknown; cause?: unknown; errors?: unknown };
  if (typeof e.errcode === "number" && (e.errcode & 0xff) === SQLITE_FULL) return true;
  if (typeof e.code === "string" && NO_SPACE_CODES.has(e.code)) return true;
  // An AggregateError: Pi's store reports the failed write together with the rollback that failed after it.
  const parts = Array.isArray(e.errors) ? e.errors : [];
  return [e.cause, ...parts].some((part) => isDiskFull(part, depth + 1));
}

export const DISK_FULL = "disk_full";
/** 507 Insufficient Storage. */
export const diskFull = () =>
  new HttpError(507, DISK_FULL, "The disk Rei uses is full. Free some space on the server, then try again.");

/** At most one line in this long about failures nobody waited for: a full disk fails many steps a second. */
const LOG_EVERY_MS = 60_000;

/**
 * Keeps the process up when work nobody waits for (a timer, a promise nobody awaits) finds the disk full. Any other
 * uncaught error still ends the process, as Node does by default.
 */
export function surviveDiskFull(target: Pick<NodeJS.Process, "on" | "off">, log: Logger): () => void {
  let loggedAt = Number.NEGATIVE_INFINITY;
  const handle = (error: unknown): void => {
    // Thrown from here, Node treats it as it would have without this handler: it prints the error and exits.
    if (!isDiskFull(error)) throw error;
    const now = performance.now();
    if (now - loggedAt < LOG_EVERY_MS) return;
    loggedAt = now;
    log.error("process.disk_full", classifyError(error));
  };
  target.on("uncaughtException", handle);
  target.on("unhandledRejection", handle);
  return () => {
    target.off("uncaughtException", handle);
    target.off("unhandledRejection", handle);
  };
}
