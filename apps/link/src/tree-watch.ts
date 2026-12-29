// Watches a folder and everything below it. Node's own recursive watch on Linux ends the process when a folder below
// cannot be listed, so here each folder gets its own watch. Elsewhere the system watches a tree by itself.
import { type Dirent, type FSWatcher, lstatSync, readdirSync, type Stats, watch } from "node:fs";
import { basename, join } from "node:path";
import { openAsOwner } from "./owner-access.ts";

interface Node {
  /** Which folder the watch is on: it follows the folder, not its name. */
  id: string;
  watcher: FSWatcher;
  children: Map<string, Node>;
}

export interface TreeWatch {
  close(): void;
}

const code = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | null)?.code;

/** What is at a path; undefined when nothing is, or when its folder cannot be entered. */
const lstat = (path: string): Stats | undefined => {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
};
const identity = (stat: Stats): string => `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;

/** Calls `onChange` with each changed path. Does not look inside `.git`. Throws when `root` cannot be watched. */
export function watchTree(root: string, onChange: (path: string) => void, onError: (error: Error) => void): TreeWatch {
  if (process.platform !== "linux") {
    const watcher = watch(root, { recursive: true, persistent: false }, (_type, name) => {
      onChange(typeof name === "string" ? join(root, name) : root);
    });
    watcher.on("error", onError);
    return watcher;
  }

  let closed = false;
  const drop = (node: Node | undefined): void => {
    if (!node) return;
    node.watcher.close();
    for (const child of node.children.values()) drop(child);
  };

  const add = (dir: string): Node | undefined => {
    const close = openAsOwner(dir);
    let node: Node | undefined;
    try {
      const children = new Map<string, Node>();
      const stat = lstatSync(dir);
      const watcher = watch(dir, { persistent: false }, (_type, name) => {
        if (!closed) changed(dir, children, typeof name === "string" ? name : undefined);
      });
      node = { id: identity(stat), watcher, children };
      watcher.on("error", (error) => {
        if (!closed) onError(error);
      });
      let list: Dirent[] = [];
      try {
        list = readdirSync(dir, { withFileTypes: true });
      } catch {
        // Gone, or another user's: a scan says when that matters.
      }
      for (const entry of list) {
        if (!entry.isDirectory() || entry.name === ".git") continue;
        const child = add(join(dir, entry.name));
        if (child) children.set(entry.name, child);
      }
      return node;
    } catch (error) {
      drop(node);
      if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(code(error) ?? "")) return undefined;
      throw error;
    } finally {
      close?.();
    }
  };

  const changed = (dir: string, children: Map<string, Node>, name: string | undefined): void => {
    const path = name === undefined ? dir : join(dir, name);
    let stat = lstat(path);
    // A change to the folder itself comes with its own name, as if it were inside itself. Not opened here, because
    // that is such a change too.
    if (name === undefined || (!stat && name === basename(dir))) {
      onChange(dir);
      return;
    }
    onChange(path);
    if (name === ".git") return;
    const close = stat ? undefined : openAsOwner(dir, 0o100);
    try {
      stat ??= lstat(path);
      const child = children.get(name);
      // The same folder keeps its watch: a new one could open it to look inside, which is a change again.
      if (child && stat && child.id === identity(stat)) return;
      drop(child);
      children.delete(name);
      if (!stat?.isDirectory()) return;
      const added = add(path);
      if (added) children.set(name, added);
    } catch (error) {
      onError(error as Error);
    } finally {
      close?.();
    }
  };

  const top = add(root);
  if (!top) throw new Error(`${root} cannot be watched`);
  return {
    close: () => {
      closed = true;
      drop(top);
    },
  };
}
