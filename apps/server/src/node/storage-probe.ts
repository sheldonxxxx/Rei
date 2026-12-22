import type { Dirent } from "node:fs";
import { readdir, stat, statfs } from "node:fs/promises";
import { join } from "node:path";
import type { StorageProbe } from "../storage/usage.ts";

/** File sizes read at a time: enough to be quick, few enough to leave room for everything else that uses the disk. */
const PARALLEL = 16;

/** The size of a folder or file. What goes while it is read, or cannot be read, counts as nothing. */
async function sizeOf(path: string): Promise<number> {
  let entries: Dirent[];
  try {
    entries = await readdir(path, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") return 0;
    return (await stat(path).catch(() => undefined))?.size ?? 0;
  }
  let bytes = 0;
  const files: string[] = [];
  for (const entry of entries) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) bytes += await sizeOf(child);
    else if (entry.isFile()) files.push(child);
  }
  for (let at = 0; at < files.length; at += PARALLEL) {
    const sizes = await Promise.all(
      files.slice(at, at + PARALLEL).map((file) =>
        stat(file).then(
          (info) => info.size,
          () => 0,
        ),
      ),
    );
    for (const size of sizes) bytes += size;
  }
  return bytes;
}

/** Measures the data directory and the folder backups are prepared in. */
export function storageProbe(dataDir: string, stagingDir: string | undefined): StorageProbe {
  return {
    async sizes() {
      const names = await readdir(dataDir);
      const sum = async (pick: (name: string) => boolean) => {
        let bytes = 0;
        for (const name of names) if (pick(name)) bytes += await sizeOf(join(dataDir, name));
        return bytes;
      };
      const database = (name: string) => name.startsWith("app.sqlite");
      // `files` is where a stack without an object store keeps them; the ledger counts those wherever they are.
      const named = new Set(["blobs", "trees", "files"]);
      return {
        traces: await sum((name) => name === "blobs"),
        chats: await sum((name) => name === "trees"),
        database: await sum(database),
        other: await sum((name) => !named.has(name) && !database(name)),
        backupCopy: stagingDir ? await sizeOf(stagingDir) : 0,
      };
    },
    async disk() {
      try {
        const info = await statfs(dataDir);
        return { freeBytes: info.bavail * info.bsize, totalBytes: info.blocks * info.bsize };
      } catch {
        return undefined;
      }
    },
  };
}
