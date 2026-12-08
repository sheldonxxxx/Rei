import { describe, expect, it } from "vitest";
import { compareFindings, fingerprint, scanSource } from "../../scripts/check-ui.mjs";

describe("ui guardrail", () => {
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
