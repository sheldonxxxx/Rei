// Gives each test run its own temporary root and removes it afterwards, so a test (or the code under test) that leaves a
// folder behind, or fails before its cleanup, does not fill the machine's temporary directory.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export default function setup() {
  const previous = process.env.TMPDIR;
  // A short name: tests open Unix sockets under it, and macOS limits their paths to 104 bytes.
  const root = mkdtempSync(join(tmpdir(), "rt-"));
  process.env.TMPDIR = root;
  return () => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    rmSync(root, { recursive: true, force: true });
  };
}
