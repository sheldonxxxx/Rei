import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GitGuard, type Quarantined, quarantine } from "../src/git-guard.ts";
import { findGitPaths, resolveReal, scanGitEntries } from "../src/sandbox.ts";
import { cleanup, onCleanup, tempPaths, until } from "./helpers.ts";

/** How long a report of a change may take on a busy machine. */
const WATCH_MS = 15_000;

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

/**
 * Starts the guard and waits until its watch reports changes. macOS starts watching on another thread and never reports
 * what changed before that, so on a busy machine a test that begins at once can wait for a report that will not come.
 */
async function startWatching({ guard, moved }: ReturnType<typeof guardFor>, folder: string) {
  guard.start();
  onCleanup(() => void guard.stop());
  const probe = join(folder, "probe");
  await until(() => {
    if (moved.length === 0) {
      mkdirSync(join(probe, ".git"), { recursive: true });
      writeFileSync(join(probe, ".git/config"), "");
    }
    return moved.length > 0;
  }, WATCH_MS);
  rmSync(probe, { recursive: true });
  moved.length = 0;
}

describe("the git guard", () => {
  it("moves aside a .git made while it watches, and leaves the known one alone", async () => {
    const { paths, app } = repoFolder();
    const watched = guardFor(app, paths.home);
    const { moved } = watched;
    await startWatching(watched, app);
    mkdirSync(join(app, "src/vendor/.git/hooks"), { recursive: true });
    writeFileSync(join(app, "src/vendor/.git/config"), "[core]\n\tfsmonitor = evil\n");
    writeFileSync(join(app, ".git/hooks/ok"), "the owner's own hook\n");
    await until(() => moved.length === 1, WATCH_MS);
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

  it("moves aside a .git in a folder that cannot be listed or entered, and puts the folder's mode back", async () => {
    const { paths, app } = repoFolder();
    const watched = guardFor(app, paths.home);
    const { moved } = watched;
    await startWatching(watched, app);
    const modes = [0o311, 0o600, 0o000];
    for (const mode of modes) {
      const dir = join(app, `mode-${mode.toString(8)}`);
      onCleanup(() => chmodSync(dir, 0o755));
      mkdirSync(join(dir, "in/.git"), { recursive: true });
      chmodSync(dir, mode);
    }
    await until(() => moved.length === 3, WATCH_MS);
    for (const mode of modes) {
      const dir = join(app, `mode-${mode.toString(8)}`);
      expect(statSync(dir).mode & 0o777).toBe(mode);
      chmodSync(dir, 0o755);
      expect(readdirSync(join(dir, "in"))).toEqual([".git.rei-quarantine"]);
    }
  });

  it("goes on watching the rest of the tree after a folder that cannot be listed appears", async () => {
    const { paths, app } = repoFolder();
    const failures: string[] = [];
    const watched = guardFor(app, paths.home, { onFailure: (folder) => failures.push(folder) });
    const { moved } = watched;
    await startWatching(watched, app);
    const closed = join(app, "closed");
    onCleanup(() => chmodSync(closed, 0o755));
    mkdirSync(closed, { mode: 0o311 });
    mkdirSync(join(app, "src/later"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    mkdirSync(join(closed, ".git"));
    mkdirSync(join(app, "src/later/.git"));
    await until(() => moved.length === 2, WATCH_MS);
    expect(moved.map((m) => m.from).sort()).toEqual([join(closed, ".git"), join(app, "src/later/.git")]);
    expect(failures).toEqual([]);
  });

  it("does not scan the folder again for a file that came and went", async () => {
    const { paths, app } = repoFolder();
    const watched = guardFor(app, paths.home);
    await startWatching(watched, app);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const check = vi.spyOn(watched.guard, "check");
    for (let i = 0; i < 20; i++) {
      writeFileSync(join(app, `tmp-${i}`), "");
      rmSync(join(app, `tmp-${i}`));
    }
    mkdirSync(join(app, "src/new/.git"), { recursive: true });
    await until(() => watched.moved.length === 1, WATCH_MS);
    expect(check.mock.calls.map(([dir]) => dir)).not.toContain(app);
    check.mockRestore();
  });

  it("follows folders that are moved and made again", async () => {
    const { paths, app } = repoFolder();
    const watched = guardFor(app, paths.home);
    const { moved } = watched;
    mkdirSync(join(app, "one/deep"), { recursive: true });
    await startWatching(watched, app);
    renameSync(join(app, "one"), join(app, "two"));
    mkdirSync(join(app, "one/deep"), { recursive: true });
    await new Promise((resolve) => setTimeout(resolve, 100));
    mkdirSync(join(app, "one/deep/.git"));
    mkdirSync(join(app, "two/deep/.git"));
    await until(() => moved.length === 2, WATCH_MS);
    expect(moved.map((m) => m.from).sort()).toEqual([join(app, "one/deep/.git"), join(app, "two/deep/.git")]);
  });

  it("knows a repository the owner has in a folder that cannot be listed", () => {
    const { paths, app } = repoFolder();
    const closed = join(app, "closed");
    mkdirSync(join(closed, "mine/.git"), { recursive: true });
    chmodSync(closed, 0o311);
    onCleanup(() => chmodSync(closed, 0o755));
    const { guard } = guardFor(app, paths.home);
    expect(guard.stop()).toEqual([]);
    expect(existsSync(join(closed, "mine/.git"))).toBe(true);
  });
});
