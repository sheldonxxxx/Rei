import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decide, macosFiles, pushedFiles } from "../../scripts/pre-push-macos.mjs";

const script = fileURLToPath(new URL("../../scripts/pre-push-macos.mjs", import.meta.url));
const ZERO = "0".repeat(40);

describe("the Mac pre-push check", () => {
  it("covers the Mac app and the protocol files it is checked against, and nothing else", () => {
    expect(
      macosFiles([
        "apps/macos/Rei/API.swift",
        "packages/protocol/generated/openapi.json",
        "packages/protocol/fixtures/rendering.json",
        "packages/protocol/src/api.ts",
        "apps/web/src/App.tsx",
        "docs/apps/macos/notes.md",
      ]),
    ).toEqual([
      "apps/macos/Rei/API.swift",
      "packages/protocol/generated/openapi.json",
      "packages/protocol/fixtures/rendering.json",
    ]);
  });

  it("checks only on a Mac with Xcode, and only when the push changes the Mac app", () => {
    const mac = ["apps/macos/Rei/API.swift"];
    expect(decide(["apps/web/src/App.tsx"], { platform: "darwin", hasXcode: true })).toBe("skip");
    expect(decide(mac, { platform: "darwin", hasXcode: true })).toBe("check");
    expect(decide(mac, { platform: "darwin", hasXcode: false })).toBe("notice");
    expect(decide(mac, { platform: "linux", hasXcode: true })).toBe("notice");
    expect(decide(mac, { platform: "darwin", hasXcode: true, skip: true })).toBe("notice");
  });

  describe("in a repository", () => {
    let repo;
    const git = (...args) => {
      const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    const tryGit = (args) => {
      const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
      return result.status === 0 ? result.stdout.trim() : null;
    };
    const commit = (path) => {
      mkdirSync(join(repo, dirname(path)), { recursive: true });
      writeFileSync(join(repo, path), `${path}\n`);
      git("add", path);
      git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", path);
      return git("rev-parse", "HEAD");
    };
    const hook = (stdin, env = {}) =>
      spawnSync(process.execPath, [script, "origin"], {
        cwd: repo,
        input: stdin,
        encoding: "utf8",
        env: { ...process.env, REI_SKIP_MACOS_CHECK: "", ...env },
      });

    beforeEach(() => {
      repo = mkdtempSync(join(tmpdir(), "rei-pre-push-"));
      git("init", "--quiet", "--initial-branch=main");
      commit("README.md");
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      git("checkout", "--quiet", "-b", "fix/topic");
    });
    afterEach(() => rmSync(repo, { recursive: true, force: true }));

    it("compares a new branch with where it left the remote's main", () => {
      commit("apps/web/src/App.tsx");
      const head = commit("apps/macos/Rei/API.swift");
      const files = pushedFiles([`refs/heads/fix/topic ${head} refs/heads/fix/topic ${ZERO}`], tryGit);
      expect(files.sort()).toEqual(["apps/macos/Rei/API.swift", "apps/web/src/App.tsx"]);
    });

    it("compares a branch the remote already has with the commit the remote holds", () => {
      const pushed = commit("apps/macos/Rei/API.swift");
      const head = commit("apps/web/src/App.tsx");
      const files = pushedFiles([`refs/heads/fix/topic ${head} refs/heads/fix/topic ${pushed}`], tryGit);
      expect(files).toEqual(["apps/web/src/App.tsx"]);
    });

    it("finds nothing in a push that deletes a branch", () => {
      expect(pushedFiles([`(delete) ${ZERO} refs/heads/fix/topic ${ZERO}`], tryGit)).toEqual([]);
    });

    it("lets a push without Mac changes through silently, and names a skipped check", () => {
      const web = commit("apps/web/src/App.tsx");
      const quiet = hook(`refs/heads/fix/topic ${web} refs/heads/fix/topic ${ZERO}\n`);
      expect(quiet.status, quiet.stderr).toBe(0);
      expect(quiet.stdout + quiet.stderr).toBe("");

      const mac = commit("apps/macos/Rei/API.swift");
      const skipped = hook(`refs/heads/fix/topic ${mac} refs/heads/fix/topic ${ZERO}\n`, { REI_SKIP_MACOS_CHECK: "1" });
      expect(skipped.status, skipped.stderr).toBe(0);
      expect(skipped.stderr).toContain("REI_SKIP_MACOS_CHECK=1 skipped");
    });
  });
});
