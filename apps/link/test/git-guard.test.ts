import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GitGuard, type Quarantined, quarantine } from "../src/git-guard.ts";
import { findGitPaths, resolveReal, scanGitEntries } from "../src/sandbox.ts";
import { cleanup, onCleanup, tempPaths, until } from "./helpers.ts";

let forcedRenameError: NodeJS.ErrnoException | undefined;

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: (from: string, to: string) => {
      if (forcedRenameError) throw forcedRenameError;
      return actual.renameSync(from, to);
    },
  };
});

afterEach(() => {
  forcedRenameError = undefined;
  cleanup();
});

function repoFolder() {
  const paths = tempPaths();
  const root = resolveReal(join(paths.home, "work"), paths.home);
  mkdirSync(join(root, "app/.git/hooks"), { recursive: true });
  mkdirSync(join(root, "app/src"), { recursive: true });
  return { paths, root, app: join(root, "app") };
}

function guardFor(folder: string, home: string, extra: Partial<ConstructorParameters<typeof GitGuard>[0]> = {}) {
  const moved: Quarantined[] = [];
  const guard = new GitGuard({
    folders: [folder],
    known: findGitPaths(folder, home).readOnly,
    onQuarantine: (m) => moved.push(m),
    onFailure: () => {},
    delayMs: 10,
    ...extra,
  });
  return { guard, moved };
}

describe("the git guard", () => {
  it("moves aside a .git made while it watches, and leaves the known one alone", async () => {
    const { paths, app } = repoFolder();
    const { guard, moved } = guardFor(app, paths.home);
    guard.start();
    onCleanup(() => void guard.stop());
    mkdirSync(join(app, "src/vendor/.git/hooks"), { recursive: true });
    writeFileSync(join(app, "src/vendor/.git/config"), "[core]\n\tfsmonitor = evil\n");
    writeFileSync(join(app, ".git/hooks/ok"), "the owner's own hook\n");
    await until(() => moved.length === 1);
    expect(moved[0]?.from).toBe(join(app, "src/vendor/.git"));
    expect(existsSync(join(app, "src/vendor/.git"))).toBe(false);
    expect(existsSync(join(app, "src/vendor/.git.rei-quarantine/config"))).toBe(true);
    expect(existsSync(join(app, ".git/hooks/ok"))).toBe(true);
  });

  it("catches on its last scan what no event reported, and a known path that now holds something else", () => {
    const { paths, app } = repoFolder();
    const other = join(paths.home, "elsewhere");
    mkdirSync(other);
    symlinkSync(other, join(app, "src/.git"));
    const { guard, moved } = guardFor(app, paths.home);
    // Never started: only the last scan runs.
    rmSync(join(app, "src/.git"));
    mkdirSync(join(app, "src/.git"));
    writeFileSync(join(app, "deep.git"), "not a .git entry\n");
    mkdirSync(join(app, "a/b/c/d/e/f/g/.git"), { recursive: true });
    expect(guard.stop().map((m) => m.from)).toEqual([join(app, "a/b/c/d/e/f/g/.git"), join(app, "src/.git")]);
    expect(moved).toHaveLength(2);
    expect(existsSync(join(app, "deep.git"))).toBe(true);
  });

  it("does not know a known symlink made again to point elsewhere", () => {
    const { paths, app } = repoFolder();
    const first = join(paths.home, "first");
    const second = join(paths.home, "second");
    mkdirSync(first);
    mkdirSync(second);
    symlinkSync(first, join(app, "src/.git"));
    const { guard } = guardFor(app, paths.home);
    rmSync(join(app, "src/.git"));
    symlinkSync(second, join(app, "src/.git"));
    expect(guard.stop().map((m) => m.from)).toEqual([join(app, "src/.git")]);
  });

  it("finishes after a crash from what it saved", () => {
    const { paths, app } = repoFolder();
    const stateFile = join(paths.state, "git-guard.json");
    const { guard } = guardFor(app, paths.home, { stateFile });
    guard.start();
    mkdirSync(join(app, "new/.git"), { recursive: true });
    // The service died here: no stop().
    const moved = GitGuard.recover(stateFile, () => {});
    expect(moved.map((m) => m.from)).toEqual([join(app, "new/.git")]);
    expect(existsSync(stateFile)).toBe(false);
    expect(existsSync(join(app, ".git"))).toBe(true);
    expect(GitGuard.recover(stateFile, () => {})).toEqual([]);
  });

  it("scans every entry, and says when a tree is too large", () => {
    const { root } = repoFolder();
    mkdirSync(join(root, "app/node_modules/x/.git"), { recursive: true });
    expect(scanGitEntries(root).entries).toEqual([join(root, "app/.git"), join(root, "app/node_modules/x/.git")]);
    expect(scanGitEntries(root, 2).complete).toBe(false);
    expect(findGitPaths(join(root, "app"), root, 2).complete).toBe(false);
  });

  it("uses a random quarantine suffix when the default slot is already taken", () => {
    const { app } = repoFolder();
    const target = join(app, "pkg/.git");
    mkdirSync(target, { recursive: true });
    mkdirSync(`${target}.rei-quarantine`, { recursive: true });
    const moved = quarantine(target);
    expect(moved?.from).toBe(target);
    expect(moved?.to).toMatch(/\.git\.rei-quarantine-[0-9a-f]{8}$/);
    expect(existsSync(target)).toBe(false);
    expect(existsSync(moved!.to)).toBe(true);
    expect(readdirSync(join(app, "pkg")).some((name) => name.startsWith(".git.rei-quarantine-"))).toBe(true);
  });

  it("temporarily makes a read-only parent writable to quarantine a .git, then restores its mode", () => {
    const { app } = repoFolder();
    const locked = join(app, "locked");
    const target = join(locked, ".git");
    mkdirSync(target, { recursive: true });
    chmodSync(locked, 0o555);
    onCleanup(() => chmodSync(locked, 0o755));
    const moved = quarantine(target);
    expect(moved?.from).toBe(target);
    expect(existsSync(target)).toBe(false);
    expect(statSync(locked).mode & 0o777).toBe(0o555);
    chmodSync(locked, 0o755);
  });

  it("reports onFailure when a new .git cannot be moved aside", () => {
    const { paths, app } = repoFolder();
    const failures: { folder: string; error: Error }[] = [];
    const { guard } = guardFor(app, paths.home, {
      onFailure: (folder, error) => failures.push({ folder, error }),
    });
    const planted = join(app, "planted/.git");
    mkdirSync(planted, { recursive: true });
    forcedRenameError = Object.assign(new Error("read-only file system"), { code: "EROFS" });
    guard.check(app);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.folder).toBe(app);
    expect(failures[0]?.error.message).toContain("read-only file system");
  });

  it("skips checks while paused and records newly created .git entries on resumeAndRescan", () => {
    const { paths, app } = repoFolder();
    const stateFile = join(paths.state, "git-guard.json");
    const { guard, moved } = guardFor(app, paths.home, { stateFile });
    guard.start();
    onCleanup(() => void guard.stop());
    guard.pause();
    const cloned = join(app, "cloned/.git");
    mkdirSync(cloned, { recursive: true });
    expect(guard.check(app)).toEqual([]);
    expect(existsSync(cloned)).toBe(true);
    guard.resumeAndRescan();
    expect(guard.check(app)).toEqual([]);
    expect(existsSync(cloned)).toBe(true);
    expect(moved).toEqual([]);
  });
});
