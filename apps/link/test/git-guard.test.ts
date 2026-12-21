import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GitGuard, type Quarantined } from "../src/git-guard.ts";
import { findGitPaths, resolveReal, scanGitEntries } from "../src/sandbox.ts";
import { cleanup, onCleanup, tempPaths, until } from "./helpers.ts";

afterEach(cleanup);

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
});
