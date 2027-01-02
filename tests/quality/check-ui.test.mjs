import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compareFindings, fingerprint, scanSource } from "../../scripts/check-ui.mjs";

describe("ui guardrail", () => {
  it("prunes what is fixed and refuses to take in anything new", () => {
    const repo = fileURLToPath(new URL("../../", import.meta.url));
    const dir = mkdtempSync(join(tmpdir(), "rei-check-ui-"));
    try {
      const page = join(dir, "apps/web/src/Page.tsx");
      const baseline = join(dir, "ui-baseline.json");
      mkdirSync(join(dir, "apps/web/src"), { recursive: true });
      cpSync(join(repo, "scripts/check-ui.mjs"), join(dir, "scripts/check-ui.mjs"));
      symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"));
      const prune = () => spawnSync(process.execPath, [join(dir, "scripts/check-ui.mjs"), "--prune"]).status;
      const accepted = () => Object.keys(JSON.parse(readFileSync(baseline, "utf8")).findings).length;
      const old = 'export const Old = () => <input type="text" />;\n';
      writeFileSync(page, old);
      const [finding] = scanSource("apps/web/src/Page.tsx", old);
      writeFileSync(baseline, JSON.stringify({ findings: { [fingerprint(finding, () => old)]: 1 } }));

      writeFileSync(page, `${old}export const New = () => <select />;\n`);
      expect(prune()).toBe(1);
      expect(accepted()).toBe(1);
      writeFileSync(page, "export const Old = () => null;\n");
      expect(prune()).toBe(0);
      expect(accepted()).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flags title attributes, raw icon buttons, primitive icon sizes, raw controls, hardcoded colors, direct dialogs, modal width overrides, and unapproved radii", () => {
    const sample = `
      export function Bad() {
        return (
          <div title="bad">
            <iframe title="allowed frame" />
            <Button size="icon-sm" onClick={() => {}}><Icon name="close" /></Button>
            <input type="text" />
            <select />
            <textarea />
            <input type="checkbox" />
            <DialogContent>hi</DialogContent>
            <Modal className="sm:max-w-lg rounded-xl bg-amber-500" title="m" onClose={() => {}}>ok</Modal>
          </div>
        );
      }
    `;
    const findings = scanSource("apps/web/src/components/Bad.tsx", sample);
    const rules = findings.map((f) => f.rule);
    expect(rules).toContain("ui/no-title-attribute");
    expect(rules).toContain("ui/icon-button-wrapper");
    expect(rules).toContain("ui/raw-control");
    expect(rules).toContain("ui/direct-dialog");
    expect(rules).toContain("ui/modal-width");
    expect(rules).toContain("ui/allowed-radius");
    expect(rules).toContain("ui/hardcoded-color");
    expect(findings.some((f) => f.message.includes("<iframe"))).toBe(false);

    const primFindings = scanSource(
      "apps/web/src/components/primitives/bad.tsx",
      `<Button size="icon-sm"><Icon name="close" size="sm" /></Button>`,
    );
    expect(primFindings.map((f) => f.rule)).toEqual(["ui/primitive-icon-size"]);
  });

  it("matches baseline exceptions while catching newly added occurrences", () => {
    const source = `export const X = () => <div className="rounded-xl" />;`;
    const path = "apps/web/src/components/Sample.tsx";
    const findings = scanSource(path, source);
    expect(findings).toHaveLength(1);
    const key = fingerprint(findings[0], () => source);
    expect(compareFindings(findings, { [key]: 1 }, () => source).added).toEqual([]);
    expect(compareFindings([...findings, ...findings], { [key]: 1 }, () => source).added).toHaveLength(1);
  });
});
