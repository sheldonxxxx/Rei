// The bubblewrap sandbox for the `env` channel (ADR 0035, spec §4.4). Where the Mac denies what it must, Linux
// allows what it may: the sandbox starts from an empty filesystem and gets only the mounts listed here. The home
// folder is an empty tmpfs, so credentials and app data (~/.ssh, ~/.gnupg, browser profiles, Rei Link's own files)
// are not there at all, rather than refused by a list.
//
// Git: hooks, config and commondir make git run commands later, outside any sandbox. The Mac refuses writes to them
// by name; bubblewrap can only mount paths that exist. So every git folder in or above an added folder, found by a
// full scan when the sandbox starts, is mounted read only: sandboxed commands read history and status, and git
// commands that write (add, commit, checkout) go through `env-outside`. A `.git` created while the sandbox runs is
// moved aside by the git guard (git-guard.ts). A folder too large to scan is lent read only.
import {
  accessSync,
  constants,
  type Dirent,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { dirname, isAbsolute, join, normalize, resolve as resolvePath } from "node:path";
import { openAsOwner } from "./owner-access.ts";
import type { FolderConfig } from "./settings.ts";

/** Home-relative locations that never enter the sandbox, not even through extra readable paths or build caches. */
export const DENIED_IN_HOME = [
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  ".docker",
  ".netrc",
  ".git-credentials",
  ".pki",
  ".password-store",
  ".mozilla",
  ".config/rei-link",
  ".local/share/rei-link",
  ".config/gh",
  ".config/gcloud",
  ".config/google-chrome",
  ".config/chromium",
  ".config/BraveSoftware",
  ".config/microsoft-edge",
  ".local/share/keyrings",
];

/** Toolchains that live in the home folder, readable so sandboxed commands find their compilers and runtimes. */
export const HOME_TOOLCHAINS = [
  ".local/bin",
  ".local/lib",
  ".local/share/fnm",
  ".local/share/mise",
  ".local/share/pnpm",
  ".nvm",
  ".volta",
  ".asdf",
  ".pyenv",
  ".rbenv",
  ".sdkman",
  ".cargo/bin",
  ".rustup",
  "go/bin",
  ".bun/bin",
  ".deno/bin",
  ".nix-profile",
];

/** Top-level system locations, read only; a missing one is skipped. */
const SYSTEM = ["/usr", "/etc", "/opt", "/nix", "/snap", "/var/lib/flatpak"];
/** Top-level locations that are symlinks into /usr on merged-usr systems and folders elsewhere. */
const MERGED = ["/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32"];

/** Expands `~`, makes the path absolute and resolves symlinks through the deepest existing ancestor. */
export function resolveReal(raw: string, home: string): string {
  const trimmed = raw.trim();
  const expanded = trimmed === "~" ? home : trimmed.startsWith("~/") ? join(home, trimmed.slice(2)) : trimmed;
  if (!expanded) return "";
  let cursor = normalize(isAbsolute(expanded) ? expanded : resolvePath(expanded));
  const missing: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(cursor), ...missing.reverse());
    } catch {
      if (cursor === "/") return normalize(expanded);
      missing.push(cursor.slice(dirname(cursor).length).replace(/^\//, ""));
      cursor = dirname(cursor);
    }
  }
}

/**
 * Why a path may not be lent, or undefined when it may: the filesystem root, the home folder itself, a denied
 * location, or a folder that holds one.
 */
export function refusal(resolved: string, home: string, resolve = resolveReal): string | undefined {
  if (!resolved || resolved === "/") return "The whole filesystem cannot be lent.";
  const realHome = resolve(home, home);
  if (resolved === realHome) return "The home folder itself cannot be lent: add the folders inside it you want.";
  for (const denied of DENIED_IN_HOME.map((d) => join(realHome, d))) {
    if (resolved === denied || resolved.startsWith(`${denied}/`)) return `${denied} holds credentials or private data.`;
    if (denied.startsWith(`${resolved}/`)) return `It contains ${denied}, which holds credentials or private data.`;
  }
  return undefined;
}

/** The git entries an added folder involves, found by a full scan when the sandbox starts. */
export interface GitPaths {
  /** Git folders (and `.git` files) to mount read only. */
  readOnly: string[];
  /** False when the folder was too large to scan, or part of it cannot be read: it is then lent read only. */
  complete: boolean;
}

/** How many directory entries one folder's scan may read before it gives up. */
export const SCAN_LIMIT = 300_000;

/**
 * Visits every `.git` entry under a folder: directories, files and symlinks named `.git`, without following symlinks and
 * without looking inside a `.git`. A folder of the same owner that cannot be listed is opened while it is visited.
 * Reads at most `limit` entries; returns whether it saw everything.
 */
export function walkGitEntries(folder: string, visit: (path: string) => void, limit = SCAN_LIMIT): boolean {
  // Folders still to read, and how to close the ones that were opened, once everything below them has been read.
  const stack: (string | (() => void))[] = [folder];
  let seen = 0;
  let complete = true;
  try {
    while (stack.length) {
      const dir = stack.pop() as string | (() => void);
      if (typeof dir === "function") {
        dir();
        continue;
      }
      const close = openAsOwner(dir);
      if (close) stack.push(close);
      let list: Dirent[];
      try {
        list = readdirSync(dir, { withFileTypes: true });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // Another user's folder: it matters only when something could still be put inside.
        if ((code === "EACCES" || code === "EPERM") && enterable(dir)) complete = false;
        continue;
      }
      seen += list.length;
      if (seen > limit) return false;
      for (const entry of list) {
        const path = join(dir, entry.name);
        if (entry.name === ".git") visit(path);
        else if (entry.isDirectory()) stack.push(path);
      }
    }
    return complete;
  } finally {
    for (const left of stack.reverse()) if (typeof left === "function") left();
  }
}

function enterable(dir: string): boolean {
  try {
    accessSync(dir, constants.W_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The `.git` entries `walkGitEntries` visits, sorted; `complete` says whether it saw everything. */
export function scanGitEntries(folder: string, limit = SCAN_LIMIT): { entries: string[]; complete: boolean } {
  const entries: string[] = [];
  const complete = walkGitEntries(folder, (path) => entries.push(path), limit);
  return { entries: entries.sort(), complete };
}

/** Reads `gitdir: <path>` from a `.git` file. */
function gitdirOf(file: string): string | undefined {
  try {
    const match = /^gitdir:\s*(.+)\s*$/m.exec(readFileSync(file, "utf8"));
    if (!match?.[1]) return undefined;
    return resolvePath(dirname(file), match[1].trim());
  } catch {
    return undefined;
  }
}

/** The common git folder a worktree or submodule git folder names in `commondir`, if any. */
function commondirOf(gitdir: string): string | undefined {
  try {
    const rel = readFileSync(join(gitdir, "commondir"), "utf8").trim();
    return rel ? resolvePath(gitdir, rel) : undefined;
  } catch {
    return undefined;
  }
}

/** Adds a `.git` entry and every git folder it leads to. False when the entry is there but cannot be reached. */
function addGitEntry(entry: string, out: Set<string>): boolean {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(entry);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  out.add(entry);
  const gitdir = stat.isFile() ? gitdirOf(entry) : stat.isDirectory() ? entry : undefined;
  if (!gitdir || !existsSync(gitdir)) return true;
  out.add(gitdir);
  const common = commondirOf(gitdir);
  if (common && existsSync(common)) out.add(common);
  return true;
}

/**
 * Every git entry an added folder involves: the repository it is in when it is below the top of one, every `.git`
 * inside it (repositories, submodules, worktrees), and the git folders those point to.
 */
export function findGitPaths(folder: string, home: string, limit = SCAN_LIMIT): GitPaths {
  const found = new Set<string>();
  for (let cursor = dirname(folder); cursor !== "/" && cursor.length > 1; cursor = dirname(cursor)) {
    if (existsSync(join(cursor, ".git"))) {
      addGitEntry(join(cursor, ".git"), found);
      break;
    }
    if (cursor === home) break;
  }
  const scan = scanGitEntries(folder, limit);
  let reached = true;
  for (const entry of scan.entries) if (!addGitEntry(entry, found)) reached = false;
  return { readOnly: [...found].sort(), complete: scan.complete && reached };
}

export interface SandboxInput {
  folders: readonly FolderConfig[];
  extraReadable: readonly string[];
  buildCaches: readonly string[];
  network: boolean;
  home: string;
  /** The sandbox's own caches, writable. */
  cacheRoot: string;
  /** A temporary folder shared with the unsandboxed daemon, writable, at the same path inside and out. */
  tempDir: string;
  /** The pi-env binary, readable. */
  piEnv: string;
  /** The login shell, which must exist inside (usually under /usr). */
  shell: string;
  /** Git entries per folder path (found by findGitPaths; a test passes its own). */
  git: (folder: string) => GitPaths;
  /** For tests: what is on disk. */
  exists?: (path: string) => boolean;
  symlinkTarget?: (path: string) => string | undefined;
  resolve?: (raw: string, home: string) => string;
}

const defaultSymlink = (path: string) => {
  try {
    return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : undefined;
  } catch {
    return undefined;
  }
};

/** The bubblewrap arguments before the command; mounts go parents first, so a nested rule wins. */
export function bwrapArgs(input: SandboxInput): string[] {
  const exists = input.exists ?? existsSync;
  const symlinkTarget = input.symlinkTarget ?? defaultSymlink;
  const resolve = input.resolve ?? resolveReal;
  const home = resolve(input.home, input.home);
  const args = ["--die-with-parent", "--new-session", "--unshare-all"];
  if (input.network) args.push("--share-net");
  args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp");

  for (const path of SYSTEM) if (exists(path)) args.push("--ro-bind", path, path);
  for (const path of MERGED) {
    const target = symlinkTarget(path);
    if (target) args.push("--symlink", target, path);
    else if (exists(path)) args.push("--ro-bind", path, path);
  }
  // Name resolution with network on: /etc/resolv.conf often points into /run.
  if (input.network)
    for (const path of ["/run/systemd/resolve", "/run/resolvconf"])
      if (exists(path)) args.push("--ro-bind", path, path);

  // An empty home, then only what is listed below.
  args.push("--tmpfs", home);
  const mounts: { path: string; mode: "ro" | "rw" }[] = [];
  const allowed = (path: string) => path && refusal(path, home, resolve) === undefined;
  for (const rel of [".gitconfig", ".config/git", ...HOME_TOOLCHAINS]) {
    const path = join(home, rel);
    if (exists(path)) mounts.push({ path, mode: "ro" });
  }
  for (const raw of input.extraReadable) {
    const path = resolve(raw, home);
    if (allowed(path) && exists(path)) mounts.push({ path, mode: "ro" });
  }
  for (const raw of input.buildCaches) {
    const path = resolve(raw, home);
    if (allowed(path) && exists(path)) mounts.push({ path, mode: "rw" });
  }
  mounts.push({ path: input.cacheRoot, mode: "rw" }, { path: input.tempDir, mode: "rw" });
  mounts.push({ path: input.piEnv, mode: "ro" });
  if (input.shell.startsWith(`${home}/`) && exists(input.shell)) mounts.push({ path: input.shell, mode: "ro" });
  const folders = input.folders
    .map((f) => ({ ...f, real: resolve(f.path, home) }))
    .filter((f) => allowed(f.real) && exists(f.real));
  for (const folder of folders) mounts.push({ path: folder.real, mode: folder.readOnly ? "ro" : "rw" });

  // Parents first; at the same path the later (folder) rule wins.
  const ordered = mounts
    .map((m, index) => ({ ...m, index }))
    .sort((a, b) => a.path.split("/").length - b.path.split("/").length || a.index - b.index);
  const seen = new Map<string, "ro" | "rw">();
  for (const mount of ordered) seen.set(mount.path, mount.mode);
  for (const [path, mode] of seen) args.push(mode === "rw" ? "--bind" : "--ro-bind", path, path);

  // Git folders last: read only, over any writable folder that holds them.
  const git = new Set<string>();
  for (const folder of folders) for (const path of input.git(folder.real).readOnly) git.add(path);
  for (const path of [...git].sort((a, b) => a.length - b.length)) args.push("--ro-bind", path, path);

  args.push("--chdir", folders[0]?.real ?? home);
  return args;
}

/**
 * The environment that points package managers and compilers at the sandbox's own caches instead of the owner's
 * (`~/.npm`, `~/.cache`, `~/.cargo`, `~/go`), which hold code that later runs with no sandbox.
 */
export function cacheEnvironment(root: string): Record<string, string> {
  return {
    npm_config_cache: `${root}/npm`,
    YARN_CACHE_FOLDER: `${root}/yarn`,
    npm_config_store_dir: `${root}/pnpm-store`,
    BUN_INSTALL_CACHE_DIR: `${root}/bun`,
    XDG_CACHE_HOME: `${root}/xdg`,
    PIP_CACHE_DIR: `${root}/pip`,
    UV_CACHE_DIR: `${root}/uv/cache`,
    UV_TOOL_DIR: `${root}/uv/tools`,
    UV_PYTHON_INSTALL_DIR: `${root}/uv/python`,
    CARGO_HOME: `${root}/cargo`,
    GOPATH: `${root}/go`,
    GOMODCACHE: `${root}/go/pkg/mod`,
    GOCACHE: `${root}/go/build`,
  };
}
