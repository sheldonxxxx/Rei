import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Paths that fail to be read or copied, with the error code each gives. Permissions would not stop a root test run. */
const broken = vi.hoisted(() => new Map<string, string>());
const failure = vi.hoisted(() => (path: unknown): void => {
  const code = broken.get(String(path));
  if (code) throw Object.assign(new Error(`${code}: simulated, '${String(path)}'`), { code });
});
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const readdirSync = (path: string, options: never) => {
    failure(path);
    return fs.readdirSync(path, options);
  };
  return { ...fs, readdirSync, default: { ...fs, readdirSync } };
});
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  const copyFile = async (from: string, to: string) => {
    failure(from);
    return fs.copyFile(from, to);
  };
  return { ...fs, copyFile, default: { ...fs, copyFile } };
});

import { BundleWriter } from "../src/node/backup-bundle.ts";
import { mirrorTree, walkFiles } from "../src/node/backup-files.ts";
import { nullLogger } from "../src/util/log.ts";
import { backupFixture } from "./helpers/backup.ts";

let root: string;
let from: string;
let to: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rei-mirror-"));
  from = join(root, "from");
  to = join(root, "to");
  mkdirSync(join(from, "sub"), { recursive: true });
  writeFileSync(join(from, "a.txt"), "a");
  writeFileSync(join(from, "sub", "b.txt"), "b");
});
afterEach(() => {
  broken.clear();
  rmSync(root, { recursive: true, force: true });
});

describe("mirrorTree", () => {
  it.each(["EACCES", "EIO", "ENOSPC"])("stops and names the file when a copy fails with %s", async (code) => {
    broken.set(join(from, "sub", "b.txt"), code);
    await expect(mirrorTree(from, to)).rejects.toThrow(new RegExp(`Could not copy sub/b\\.txt: ${code}`));
    expect(existsSync(join(to, "sub", "b.txt"))).toBe(false);
    expect(existsSync(join(to, "sub", "b.txt.partial"))).toBe(false);
  });

  it("passes over a file that was removed while it ran", async () => {
    broken.set(join(from, "sub", "b.txt"), "ENOENT");
    expect(await mirrorTree(from, to)).toEqual({ copied: 1, removed: 0 });
    expect(readFileSync(join(to, "a.txt"), "utf8")).toBe("a");
  });
});

describe("walkFiles", () => {
  it("stops at a directory it cannot read, and takes one that is gone as empty", () => {
    broken.set(join(from, "sub"), "EACCES");
    expect(() => walkFiles(from)).toThrow("Could not read the directory sub.");
    broken.set(join(from, "sub"), "ENOENT");
    expect(walkFiles(from)).toEqual(["a.txt"]);
    expect(walkFiles(join(root, "nowhere"))).toEqual([]);
  });
});

describe("a backup with a file it cannot copy", () => {
  it("fails with the file's name and writes no manifest, instead of leaving the file out", async () => {
    const fx = backupFixture();
    try {
      const dir = join(fx.stagingDir, "bundle");
      const write = () =>
        new BundleWriter({
          dir,
          dataDir: fx.dataDir,
          db: fx.db,
          objects: fx.objects,
          gatewayState: undefined,
          expectedObjects: () => 0,
          appVersion: "9.9.9",
          host: "rei",
          log: nullLogger,
          now: () => fx.clock.t,
        }).write("manual");
      broken.set(join(fx.dataDir, "sessions", "a.jsonl"), "EACCES");
      await expect(write()).rejects.toThrow(/Could not copy sessions\/a\.jsonl/);
      expect(existsSync(join(dir, "manifest.json"))).toBe(false);
      // Once the file can be read again, the next run holds it.
      broken.clear();
      expect((await write()).manifest.files.map((f) => f.path)).toContain("files/sessions/a.jsonl");
    } finally {
      fx.cleanup();
    }
  });
});
