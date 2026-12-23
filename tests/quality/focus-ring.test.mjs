// Keyboard focus is always visible: index.css outlines every focused control, whatever its classes say. A text field in a box
// that shows the focus for it (data-focus-ring="box", such as the message box) is the one exception.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const css = readFileSync(new URL("../../apps/web/src/index.css", import.meta.url), "utf8");
const at = (rule) => css.indexOf(`\n${rule} {`);

it("the exception for a field in a box follows the general focus rule, since the later of two equal rules counts", () => {
  expect(at(":where(:focus-visible)")).toBeGreaterThan(0);
  expect(at(':where([data-focus-ring="box"] textarea:focus-visible)')).toBeGreaterThan(at(":where(:focus-visible)"));
});

it("the exception keeps an outline for high contrast mode, which drops the box's ring", () => {
  const rule = css.slice(at(':where([data-focus-ring="box"] textarea:focus-visible)'));
  expect(rule.slice(0, rule.indexOf("}"))).toMatch(/outline-color: transparent;/);
});
