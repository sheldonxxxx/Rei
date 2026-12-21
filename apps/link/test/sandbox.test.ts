import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { probeBubblewrap } from "../src/env.ts";
import { bwrapArgs, cacheEnvironment, findGitPaths, refusal, resolveReal, type SandboxInput } from "../src/sandbox.ts";
import { cleanup, tempPaths } from "./helpers.ts";

afterEach(cleanup);

const HOME = "/home/me";
const ON_DISK = new Set([
  "/usr",
  "/etc",
  "/opt",
  "/lib64",
  "/home/me/.gitconfig",
  "/home/me/.cargo/bin",
  "/home/me/src/app",
  "/home/me/docs",
  "/home/me/notes",
  "/home/me/.ssh",
  "/srv/data",
  "/run/systemd/resolve",
]);

function input(over: Partial<SandboxInput> = {}): SandboxInput {
  return {
    folders: [
      { key: "app", name: "app", path: "/home/me/src/app", readOnly: false },
      { key: "docs", name: "docs", path: "/home/me/docs", readOnly: true },
    ],
    extraReadable: [],
    buildCaches: [],
    network: false,
    home: HOME,
    cacheRoot: "/home/me/.cache/rei-link/sandbox",
    tempDir: "/home/me/.cache/rei-link/tmp",
    piEnv: "/usr/lib/node_modules/rei-link/node_modules/pi-env",
    shell: "/bin/bash",
    git: (folder) => ({ readOnly: folder === "/home/me/src/app" ? ["/home/me/src/app/.git"] : [], complete: true }),
    exists: (path) => ON_DISK.has(path),
    symlinkTarget: (path) => ({ "/bin": "usr/bin", "/lib": "usr/lib", "/sbin": "usr/sbin" })[path],
    resolve: (raw) => raw,
    ...over,
  };
}

/** The [mode, path] pairs of the mounts, in order. */
function mounts(args: string[]): [string, string][] {
  const out: [string, string][] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (["--bind", "--ro-bind", "--tmpfs", "--symlink"].includes(arg)) {
      out.push([arg, arg === "--tmpfs" ? (args[i + 1] ?? "") : (args[i + 2] ?? "")]);
      i += arg === "--tmpfs" ? 1 : 2;
    }
  }
  return out;
}

describe("the bubblewrap sandbox", () => {
  it("starts from nothing: no network, an empty home, and only what is lent", () => {
    const args = bwrapArgs(input());
    expect(args.slice(0, 3)).toEqual(["--die-with-parent", "--new-session", "--unshare-all"]);
    expect(args).not.toContain("--share-net");
    const m = mounts(args);
    expect(m).toContainEqual(["--tmpfs", HOME]);
    expect(m).toContainEqual(["--ro-bind", "/usr"]);
    expect(m).toContainEqual(["--symlink", "/bin"]);
    expect(m).toContainEqual(["--ro-bind", "/lib64"]);
    expect(m).toContainEqual(["--bind", "/home/me/src/app"]);
    expect(m).toContainEqual(["--ro-bind", "/home/me/docs"]);
    expect(m).toContainEqual(["--ro-bind", "/home/me/.gitconfig"]);
    expect(m).toContainEqual(["--ro-bind", "/home/me/.cargo/bin"]);
    expect(m).toContainEqual(["--bind", "/home/me/.cache/rei-link/sandbox"]);
    // Nothing else of home, and no /srv, /run or /var.
    const paths = m.map(([, p]) => p);
    expect(paths).not.toContain("/home/me/.ssh");
    expect(paths).not.toContain("/home/me/notes");
    expect(paths.some((p) => p.startsWith("/srv") || p.startsWith("/run") || p.startsWith("/var"))).toBe(false);
    expect(args.slice(-2)).toEqual(["--chdir", "/home/me/src/app"]);
  });

  it("mounts the empty home before anything in it, and git folders read only after the folder", () => {
    const m = mounts(bwrapArgs(input()));
    const at = (mode: string, path: string) => m.findIndex(([a, p]) => a === mode && p === path);
    expect(at("--tmpfs", HOME)).toBeLessThan(at("--bind", "/home/me/src/app"));
    expect(at("--bind", "/home/me/src/app")).toBeLessThan(at("--ro-bind", "/home/me/src/app/.git"));
  });

  it("shares the network and name resolution only when it is on", () => {
    const args = bwrapArgs(input({ network: true }));
    expect(args).toContain("--share-net");
    expect(mounts(args)).toContainEqual(["--ro-bind", "/run/systemd/resolve"]);
  });

  it("refuses private locations as extra readable paths and caches", () => {
    const args = bwrapArgs(input({ extraReadable: ["/home/me/.ssh", "/srv/data", "/"], buildCaches: [HOME] }));
    const paths = mounts(args).map(([, p]) => p);
    expect(paths).toContain("/srv/data");
    expect(paths).not.toContain("/home/me/.ssh");
    expect(paths).not.toContain("/");
    expect(mounts(args).filter(([mode, p]) => mode === "--bind" && p === HOME)).toEqual([]);
  });

  it("drops a folder that is private or missing", () => {
    const args = bwrapArgs(
      input({
        folders: [
          { key: "ssh", name: "ssh", path: "/home/me/.ssh", readOnly: false },
          { key: "gone", name: "gone", path: "/home/me/gone", readOnly: false },
        ],
      }),
    );
    const paths = mounts(args).map(([, p]) => p);
    expect(paths).not.toContain("/home/me/.ssh");
    expect(paths).not.toContain("/home/me/gone");
    expect(args.slice(-2)).toEqual(["--chdir", HOME]);
  });

  it("says why a path cannot be lent", () => {
    const same = (raw: string) => raw;
    expect(refusal("/", HOME, same)).toMatch(/whole filesystem/);
    expect(refusal(HOME, HOME, same)).toMatch(/home folder itself/);
    expect(refusal(`${HOME}/.ssh/keys`, HOME, same)).toMatch(/credentials/);
    expect(refusal(`${HOME}/.config`, HOME, same)).toMatch(/contains/);
    expect(refusal(`${HOME}/src`, HOME, same)).toBeUndefined();
  });

  it("keeps package and compiler caches inside its own folder", () => {
    const env = cacheEnvironment("/c");
    for (const value of Object.values(env)) expect(value.startsWith("/c/")).toBe(true);
    expect(env).toMatchObject({ npm_config_cache: "/c/npm", CARGO_HOME: "/c/cargo", GOPATH: "/c/go" });
  });
});

describe("finding git folders", () => {
  it("finds the folder's repository, every nested one, a worktree's common folder and the repository above", () => {
    const { home } = tempPaths();
    const real = resolveReal(home, home);
    const mk = (path: string) => mkdirSync(join(real, path), { recursive: true });
    mk("outer/.git");
    mk("outer/inner/.git/hooks");
    mk("outer/inner/vendor/lib/.git");
    mk("main/.git/worktrees/wt");
    writeFileSync(join(real, "main/.git/worktrees/wt/commondir"), "../..\n");
    mk("outer/inner/wt");
    writeFileSync(join(real, "outer/inner/wt/.git"), `gitdir: ${join(real, "main/.git/worktrees/wt")}\n`);
    mk("outer/inner/node_modules/pkg/.git");

    const found = findGitPaths(join(real, "outer/inner"), real).readOnly;
    expect(found).toContain(join(real, "outer/.git"));
    expect(found).toContain(join(real, "outer/inner/.git"));
    expect(found).toContain(join(real, "outer/inner/vendor/lib/.git"));
    expect(found).toContain(join(real, "outer/inner/wt/.git"));
    expect(found).toContain(join(real, "main/.git/worktrees/wt"));
    expect(found).toContain(join(real, "main/.git"));
    expect(found).toContain(join(real, "outer/inner/node_modules/pkg/.git"));
  });
});

// The real thing, where bubblewrap works (Linux CI installs it and allows user namespaces).
describe.runIf(process.platform === "linux" && probeBubblewrap() === undefined)("bubblewrap on this machine", () => {
  function sandboxed(script: string, over: Partial<SandboxInput> = {}) {
    const paths = tempPaths();
    const home = resolveReal(paths.home, paths.home);
    for (const dir of ["work/app/.git/hooks", "work/docs", ".ssh", "cache", "tmp"])
      mkdirSync(join(home, dir), { recursive: true });
    writeFileSync(join(home, ".ssh/id_ed25519"), "secret\n");
    writeFileSync(join(home, "work/app/.git/config"), "[core]\n");
    writeFileSync(join(home, "notes.txt"), "private\n");
    const args = bwrapArgs({
      folders: [
        { key: "app", name: "app", path: join(home, "work/app"), readOnly: false },
        { key: "docs", name: "docs", path: join(home, "work/docs"), readOnly: true },
      ],
      extraReadable: [],
      buildCaches: [],
      network: false,
      home,
      cacheRoot: join(home, "cache"),
      tempDir: join(home, "tmp"),
      piEnv: "/bin/sh",
      shell: "/bin/sh",
      git: (folder) => findGitPaths(folder, home),
      ...over,
    });
    const run = spawnSync("bwrap", [...args, "/bin/sh", "-c", script], {
      encoding: "utf8",
      env: { HOME: home, PATH: "/usr/bin:/bin" },
    });
    return { home, status: run.status, out: run.stdout.trim(), err: run.stderr };
  }

  it("lets commands write a writable folder and nothing else of the home folder", () => {
    const { home, out, err } = sandboxed(
      'touch app.txt && echo wrote; cat "$HOME/.ssh/id_ed25519" 2>/dev/null || echo no-ssh; cat "$HOME/notes.txt" 2>/dev/null || echo no-notes; touch ../docs/x 2>/dev/null || echo docs-ro; echo x >> .git/config 2>/dev/null || echo git-ro; mkdir .git/hooks/x 2>/dev/null || echo hooks-ro',
    );
    expect(out.split("\n"), err).toEqual(["wrote", "no-ssh", "no-notes", "docs-ro", "git-ro", "hooks-ro"]);
    expect(existsSync(join(home, "work/app/app.txt"))).toBe(true);
  });

  it("has no network but its own loopback while network is off", () => {
    const { out, err } = sandboxed("tail -n +3 /proc/net/dev | cut -d: -f1 | tr -d ' '");
    expect(out.split("\n"), err).toEqual(["lo"]);
  });
});
