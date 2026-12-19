// The Mac app check before a push: `.husky/pre-push` runs `node scripts/pre-push-macos.mjs`, with git's pre-push
// lines on stdin (`<local ref> <local sha> <remote ref> <remote sha>`).
//
// CI cannot build the Mac app while GitHub-hosted macOS runners time out (the `macos` job is a placeholder), so a push
// that changes the Mac app, or the protocol files it is checked against, runs `npm run check:macos` here first. A
// failing check stops the push. A push that changes none of those files, or that comes from a machine without Xcode,
// passes with at most a notice. Set REI_SKIP_MACOS_CHECK=1 to skip the check for one push and say so in the pull
// request. See docs/code-quality.md#hooks-and-secrets.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** The paths CI's `macos` job watches that bear on the Mac app (`.github/workflows/ci.yml`). */
export const MACOS_PATHS = ["apps/macos/", "packages/protocol/generated/", "packages/protocol/fixtures/"];

const ZERO = /^0+$/;

/** The files among `files` that the Mac check covers. */
export function macosFiles(files) {
  return files.filter((file) => MACOS_PATHS.some((prefix) => file.startsWith(prefix)));
}

/**
 * The files a push changes, from git's pre-push lines. A new branch is compared with where it left the remote's
 * `main`; a branch the remote already has, with the commit the remote holds. A deleted ref changes nothing.
 * `git(args)` runs git and returns its trimmed output, or null when git fails.
 */
export function pushedFiles(lines, git, remote = "origin") {
  const files = new Set();
  for (const line of lines) {
    const [, localSha, , remoteSha] = line.trim().split(/\s+/);
    if (!localSha || ZERO.test(localSha)) continue;
    const known = remoteSha && !ZERO.test(remoteSha) && git(["cat-file", "-e", `${remoteSha}^{commit}`]) !== null;
    const base = known ? remoteSha : git(["merge-base", localSha, `refs/remotes/${remote}/main`]);
    const changed = base
      ? git(["diff", "--name-only", base, localSha])
      : git(["show", "--name-only", "--format=", localSha]);
    for (const file of (changed ?? "").split("\n")) if (file) files.add(file);
  }
  return [...files];
}

/** What the hook does for a push: "skip" (nothing to check), "notice" (cannot check here) or "check". */
export function decide(files, { platform = process.platform, hasXcode = false, skip = false } = {}) {
  if (macosFiles(files).length === 0) return "skip";
  if (skip) return "notice";
  if (platform !== "darwin" || !hasXcode) return "notice";
  return "check";
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const git = (args) => {
    const result = spawnSync("git", args, { encoding: "utf8" });
    return result.status === 0 ? result.stdout.trim() : null;
  };
  const lines = readFileSync(0, "utf8").split("\n").filter(Boolean);
  const files = pushedFiles(lines, git, process.argv[2] || "origin");
  const skip = process.env.REI_SKIP_MACOS_CHECK === "1";
  const hasXcode = process.platform === "darwin" && spawnSync("xcodebuild", ["-version"]).status === 0;
  const action = decide(files, { hasXcode, skip });
  if (action === "notice") {
    console.warn(
      skip
        ? "pre-push: this push changes the Mac app; REI_SKIP_MACOS_CHECK=1 skipped `npm run check:macos`. Say so in the pull request."
        : "pre-push: this push changes the Mac app, but this machine has no Xcode, so `npm run check:macos` did not run. CI does not build the Mac app either; run the check on a Mac before merging.",
    );
  } else if (action === "check") {
    console.log("pre-push: this push changes the Mac app; running `npm run check:macos` (CI cannot build it).");
    const result = spawnSync("npm", ["run", "check:macos"], { stdio: "inherit" });
    if (result.status !== 0) {
      console.error(
        "pre-push: `npm run check:macos` failed, so the push stopped. Fix it, or push with REI_SKIP_MACOS_CHECK=1 and say why in the pull request.",
      );
      process.exit(1);
    }
  }
}
