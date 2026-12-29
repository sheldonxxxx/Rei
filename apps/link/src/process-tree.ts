// Which programs run under one Rei Link started, read from /proc.
import { readdirSync, readFileSync } from "node:fs";

/** Every process below `pid`, parents first, and `pid` itself; undefined where /proc does not say. */
export function processTree(pid: number): { pid: number; parent: number }[] | undefined {
  let names: string[];
  try {
    names = readdirSync("/proc");
  } catch {
    return undefined;
  }
  const children = new Map<number, number[]>();
  let found = false;
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      // The program's name is in parentheses and may hold anything; state and parent follow the last one.
      const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      const id = Number(name);
      if (id === pid) found = true;
      children.set(parent, [...(children.get(parent) ?? []), id]);
    } catch {
      // Ended meanwhile.
    }
  }
  if (!found) return [];
  const tree = [{ pid, parent: 0 }];
  for (let i = 0; i < tree.length; i++)
    for (const child of children.get(tree[i]!.pid) ?? []) tree.push({ pid: child, parent: tree[i]!.pid });
  return tree;
}

/**
 * Whether bubblewrap runs only the daemon: bwrap, its init inside the sandbox, and the daemon, one below the other. A
 * command is a child of the daemon; what a command left behind is a second child of the init.
 */
export function onlyDaemonLeft(pid: number): boolean {
  const tree = processTree(pid);
  return tree !== undefined && tree.length === 3 && tree[2]!.parent === tree[1]!.pid;
}

/** Whether a process still runs; one that ended and only waits to be collected does not. */
export function isRunning(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return !["Z", "X"].includes(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0]!);
  } catch {
    return false;
  }
}
