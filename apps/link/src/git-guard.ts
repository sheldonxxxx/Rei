// The git guard: while the sandbox runs, a `.git` that appears in a writable folder is moved aside, so git outside the
// sandbox (the owner's terminal, an editor, `env-outside`) never reads hooks or config a sandboxed command wrote.
// The Mac's sandbox refuses to create a `.git` at all; bubblewrap cannot, so this guard watches instead (sandbox.ts).
//
// It watches each writable folder with inotify (fs.watch, recursive). Any change rescans the part of the tree it
// touched, and stopping rescans every folder in full, which also catches what a lost event would have missed.
// Existing git entries, known when the sandbox started, are mounted read only and left alone.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, type FSWatcher, lstatSync, readlinkSync, renameSync, watch } from "node:fs";
import { dirname, join, sep } from "node:path";
import { readJson, removeFile, writePrivateJson } from "./files.ts";
import { scanGitEntries } from "./sandbox.ts";

export interface Quarantined {
  from: string;
  to: string;
}

const pathExists = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

function renameWithWritableParent(path: string, to: string): Quarantined {
  try {
    renameSync(path, to);
    return { from: path, to };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EACCES" && code !== "EPERM") throw error;
    const parent = dirname(path);
    const mode = lstatSync(parent).mode & 0o777;
    if ((mode & 0o700) === 0o700) throw error;
    chmodSync(parent, mode | 0o700);
    try {
      renameSync(path, to);
      return { from: path, to };
    } finally {
      try {
        chmodSync(parent, mode);
      } catch {
        // Keep the rename result even if restoring the original mode failed.
      }
    }
  }
}

/** Moves a `.git` entry to `.git.rei-quarantine` (or a random hex suffix) beside it. */
export function quarantine(path: string): Quarantined | undefined {
  let lastError: unknown;
  for (let attempt = 0; attempt < 16; attempt++) {
    const to = `${path}.rei-quarantine${attempt === 0 ? "" : `-${randomBytes(4).toString("hex")}`}`;
    if (pathExists(to)) continue;
    try {
      return renameWithWritableParent(path, to);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" && !pathExists(path)) return undefined;
      lastError = error;
      if (code === "ENOTEMPTY" || code === "EEXIST" || code === "EISDIR") continue;
      break;
    }
  }
  if (!pathExists(path)) return undefined;
  throw lastError instanceof Error ? lastError : new Error(`Could not move ${path} out of the way.`);
}

export interface GitGuardOptions {
  /** Writable folders, resolved. */
  folders: readonly string[];
  /** Git entries that existed when the sandbox started (they are read only inside it). */
  known: Iterable<string>;
  onQuarantine: (moved: Quarantined) => void;
  /** A folder could not be watched: the caller stops the sandbox. */
  onFailure: (folder: string, error: Error) => void;
  /**
   * Where the guard keeps its folders and known entries while it runs. If Rei Link stops without the last scan (a
   * crash, a kill), the next start finishes it from this file (GitGuard.recover), so a `.git` made then is not
   * mistaken for one the owner had.
   */
  stateFile?: string;
  /** For tests: how long a change waits before its rescan. */
  delayMs?: number;
}

interface GuardState {
  folders: string[];
  known: [string, string][];
}

/**
 * What makes an entry the same one: device, inode, birth time and kind. An inode alone is not enough, because a
 * file system reuses a freed inode at once (ext4 does), so a `.git` removed and made again can get the old number.
 */
function identity(path: string): string {
  const stat = lstatSync(path);
  // Where a file system keeps no birth time, a symlink made again in its place is told apart by where it points.
  const kind = stat.isSymbolicLink() ? `l>${readlinkSync(path)}` : stat.isDirectory() ? "d" : "f";
  return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}:${kind}`;
}

export class GitGuard {
  readonly #options: GitGuardOptions;
  /** Known entries by path, with the identity each had: a known path that now holds another entry is not known. */
  readonly #known = new Map<string, string>();
  readonly #watchers: FSWatcher[] = [];
  readonly #pending = new Set<string>();
  #timer: NodeJS.Timeout | undefined;
  #paused = false;
  #stopped = false;

  constructor(options: GitGuardOptions) {
    this.#options = options;
    for (const path of options.known) {
      try {
        this.#known.set(path, identity(path));
      } catch {
        // Gone already: not known.
      }
    }
  }

  /** Finishes the last scan of a guard that stopped without it, if one did. */
  static recover(stateFile: string, onQuarantine: (moved: Quarantined) => void): Quarantined[] {
    const state = readJson(stateFile) as Partial<GuardState> | undefined;
    if (!state) return [];
    const guard = new GitGuard({ folders: state.folders ?? [], known: [], onQuarantine, onFailure: () => {} });
    for (const [path, id] of state.known ?? []) if (typeof id === "string") guard.#known.set(path, id);
    const moved = guard.#options.folders.flatMap((folder) => guard.check(folder));
    removeFile(stateFile);
    return moved;
  }

  /** Starts watching; throws when a folder cannot be watched. */
  start(): void {
    if (this.#options.stateFile)
      writePrivateJson(this.#options.stateFile, {
        folders: [...this.#options.folders],
        known: [...this.#known],
      } satisfies GuardState);
    for (const folder of this.#options.folders) {
      const watcher = watch(folder, { recursive: true, persistent: false }, (_type, name) => {
        this.#changed(folder, typeof name === "string" ? name : undefined);
      });
      watcher.on("error", (error) => {
        if (!this.#stopped) this.#options.onFailure(folder, error);
      });
      this.#watchers.push(watcher);
    }
  }

  /** Pauses watching and clears pending rescans while an outside-sandbox command runs. */
  pause(): void {
    if (this.#paused || this.#stopped) return;
    this.#paused = true;
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    this.#pending.clear();
  }

  /** Records newly present `.git` entries as known, updates stateFile, and resumes watching. */
  resumeAndRescan(): void {
    if (this.#stopped) return;
    for (const folder of this.#options.folders) {
      try {
        if (!lstatSync(folder).isDirectory()) continue;
      } catch {
        continue;
      }
      for (const entry of scanGitEntries(folder).entries) {
        try {
          this.#known.set(entry, identity(entry));
        } catch {
          // Gone already: leave out.
        }
      }
    }
    if (this.#options.stateFile)
      writePrivateJson(this.#options.stateFile, {
        folders: [...this.#options.folders],
        known: [...this.#known],
      } satisfies GuardState);
    this.#paused = false;
  }

  /** Stops watching, then scans every folder once more unless paused for an outside run. */
  stop(): Quarantined[] {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    for (const watcher of this.#watchers.splice(0)) watcher.close();
    this.#pending.clear();
    const moved = this.#paused ? [] : this.#options.folders.flatMap((folder) => this.check(folder));
    if (this.#options.stateFile) removeFile(this.#options.stateFile);
    return moved;
  }

  /** Moves aside every unknown `.git` under `dir`. */
  check(dir: string): Quarantined[] {
    if (this.#paused) return [];
    const moved: Quarantined[] = [];
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(dir);
    } catch {
      return moved;
    }
    const entries = dir.endsWith(`${sep}.git`) ? [dir] : stat.isDirectory() ? scanGitEntries(dir).entries : [];
    for (const entry of entries) {
      if (this.#isKnown(entry)) continue;
      try {
        const result = quarantine(entry);
        if (result) {
          moved.push(result);
          this.#options.onQuarantine(result);
        }
      } catch (error) {
        this.#options.onFailure(dir, error instanceof Error ? error : new Error(String(error)));
      }
    }
    return moved;
  }

  #isKnown(entry: string): boolean {
    const id = this.#known.get(entry);
    if (id === undefined) return false;
    try {
      return identity(entry) === id;
    } catch {
      return false;
    }
  }

  #changed(folder: string, name: string | undefined): void {
    if (this.#stopped || this.#paused) return;
    // Rescan from the first `.git` in the changed path, or from the changed entry itself (a new directory may
    // already hold one by the time its own watch starts).
    let target = folder;
    if (name) {
      const parts = name.split(sep);
      const at = parts.indexOf(".git");
      target = join(folder, ...(at >= 0 ? parts.slice(0, at + 1) : parts));
      if (at < 0 && !existsSync(target)) target = dirname(target);
    }
    this.#pending.add(target);
    if (!this.#timer)
      this.#timer = setTimeout(() => {
        this.#timer = undefined;
        const targets = [...this.#pending];
        this.#pending.clear();
        for (const dir of targets) this.check(dir);
      }, this.#options.delayMs ?? 50);
  }
}
