import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { titleProblem } from "../../scripts/check-pr-title.mjs";

const script = fileURLToPath(new URL("../../scripts/check-pr-title.mjs", import.meta.url));
const run = (args, env = {}) =>
  spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env: { ...process.env, PR_TITLE: "", ...env } });

describe("the pull request title gate", () => {
  it.each([
    "feat: add chat export",
    "fix(server): handle session pagination",
    "docs: add the production development workflow",
    "feat(web)!: drop the legacy settings page",
    "chore(deps): bump the npm-minor-patch group across 1 directory with 24 updates",
    "chore(release): v0.2.0",
    "revert: feat(web): add chat export",
    "ci(android/gradle): cache the wrapper",
  ])("accepts %j", (title) => {
    expect(titleProblem(title)).toBeNull();
  });

  it.each([
    ["", /empty/],
    ["Add chat export", /not `type\(scope\): summary`/],
    ["feature: add chat export", /not `type\(scope\): summary`/],
    ["feat:add chat export", /not `type\(scope\): summary`/],
    ["feat(): add chat export", /not `type\(scope\): summary`/],
    ["Feat(web): add chat export", /not `type\(scope\): summary`/],
    ["feat(web): add chat export.", /period/],
    [" feat: add chat export", /whitespace/],
    [`feat: ${"x".repeat(150)}`, /characters/],
  ])("rejects %j", (title, reason) => {
    expect(titleProblem(title)).toMatch(reason);
  });

  it("reads the title from an argument or from PR_TITLE, and exits 1 on a bad one", () => {
    expect(run(["fix: a real fix"]).status).toBe(0);
    expect(run([], { PR_TITLE: "fix: from the environment" }).status).toBe(0);
    const bad = run([], { PR_TITLE: "WIP" });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("check-pr-title:");
  });
});

describe("scripts that are also modules", () => {
  it("run from a folder whose name has a space or another script's letters", () => {
    const dir = mkdtempSync(join(tmpdir(), "rei-scripts-"));
    try {
      const folder = join(dir, "my 專案");
      mkdirSync(folder);
      cpSync(script, join(folder, "check-pr-title.mjs"));
      const run = spawnSync(process.execPath, [join(folder, "check-pr-title.mjs"), "no type here"], {
        encoding: "utf8",
      });
      expect(run.status).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("know that they were started with import.meta.main, and not by comparing addresses", () => {
    for (const folder of ["../../scripts/", "../../apps/server/scripts/"]) {
      const path = fileURLToPath(new URL(folder, import.meta.url));
      for (const name of readdirSync(path).filter((f) => /\.m?[jt]s$/.test(f)))
        expect(readFileSync(join(path, name), "utf8"), name).not.toMatch(
          /import\.meta\.url\)?(\.pathname)? === [^\n]*process\.argv/,
        );
    }
  });
});
