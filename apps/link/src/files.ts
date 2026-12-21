// Private files: written atomically with mode 0600 into folders made 0700, and refused when others can read them.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

/** Writes JSON to a temporary file in the same folder, then renames it over the old one. */
export function writePrivateJson(path: string, value: unknown): void {
  ensurePrivateDir(dirname(path));
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, path);
}

/** The parsed file, or undefined when it does not exist. A file that does not parse throws. */
export function readJson(path: string): unknown {
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, "utf8"));
}

export function removeFile(path: string): void {
  rmSync(path, { force: true });
}

/** A sentence when the file exists and its group or others can read or write it; undefined when it is private. */
export function exposure(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  const mode = statSync(path).mode & 0o777;
  if ((mode & 0o077) === 0) return undefined;
  return `${path} can be read by other users (mode ${mode.toString(8)}). Run: chmod 600 ${path}`;
}
