import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { SUITES } from "../../scripts/browser-suites.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));

/** Server test files that read process.env.REI_BROWSER_CDP: they skip in the ordinary run and need a real Chromium. */
function browserSuites() {
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(path);
      else if (
        entry.name.endsWith(".test.ts") &&
        readFileSync(join(root, path), "utf8").includes("process.env.REI_BROWSER_CDP")
      )
        found.push(path);
    }
  };
  walk("apps/server/test");
  return found.sort();
}

describe("the real-Chromium suites", () => {
  it("are all run by npm run test:browser-drivers", () => {
    expect([...SUITES].sort()).toEqual(browserSuites());
    for (const suite of SUITES) expect(existsSync(join(root, suite)), suite).toBe(true);
  });

  it("each start the browser-drivers job in CI when they change", () => {
    const workflow = YAML.parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8"));
    const filter = workflow.jobs["browser-drivers"].steps.find((step) => step.id === "filter");
    const paths = YAML.parse(filter.with.filters).browser;
    for (const path of [...SUITES, "scripts/browser-suites.mjs", "scripts/browser-drivers.mjs"])
      expect(paths, path).toContain(path);
  });
});
