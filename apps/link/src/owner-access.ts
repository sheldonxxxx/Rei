// A folder its owner cannot list or enter (mode 0311, 0600, 0000) hides what is inside from a scan, although the same
// owner can open it again later. The git guard opens such a folder for the moment it looks inside, then puts its mode
// back.
import { chmodSync, closeSync, constants, fstatSync, lstatSync, openSync, readlinkSync, statSync } from "node:fs";

/** Linux's O_PATH: names a folder without needing permission to read it. Node does not export it. */
const O_PATH = 0o10000000;

/** The change time each folder had once its mode was put back, so a watcher can tell that change from others. */
const restored = new Map<string, number>();

/**
 * Gives the owner the `need` permission bits on a folder that lacks them. Returns how to put its mode back, or undefined
 * when nothing was changed: the bits are there already, or the folder is gone, another user's, or not a folder.
 */
export function openAsOwner(dir: string, need = 0o500): (() => void) | undefined {
  try {
    const before = lstatSync(dir);
    if (!before.isDirectory() || before.uid !== process.getuid?.() || (before.mode & need) === need) return undefined;
    const mode = before.mode & 0o7777;
    // Through a handle, so a folder swapped for a link in between cannot turn this into a change somewhere else.
    const fd =
      process.platform === "linux"
        ? openSync(dir, O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW)
        : /* c8 ignore next */ undefined;
    const at = fd === undefined ? dir : `/proc/self/fd/${fd}`;
    const close = () => {
      if (fd !== undefined) closeSync(fd);
    };
    if (fd !== undefined && (fstatSync(fd).ino !== before.ino || readlinkSync(at) !== dir)) {
      close();
      return undefined;
    }
    try {
      chmodSync(at, mode | 0o700);
    } catch {
      close();
      return undefined;
    }
    return () => {
      try {
        chmodSync(at, mode);
        restored.set(dir, statSync(at).ctimeMs);
      } catch {
        // The folder is gone.
      }
      close();
    };
  } catch {
    return undefined;
  }
}

/** Whether the last change to this path was `openAsOwner` putting a mode back. */
export function isOwnChange(path: string): boolean {
  const at = restored.get(path);
  if (at === undefined) return false;
  try {
    if (lstatSync(path).ctimeMs === at) return true;
  } catch {
    // Gone.
  }
  restored.delete(path);
  return false;
}
