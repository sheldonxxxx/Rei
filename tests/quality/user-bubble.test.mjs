// User message bubbles stay visible on both the canvas and card/popover surfaces across light and dark schemes.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const indexCss = readFileSync(new URL("../../apps/web/src/index.css", import.meta.url), "utf8");
const appCss = readFileSync(new URL("../../apps/web/src/styles/app.css", import.meta.url), "utf8");

it("defines surface-aware user bubble tokens and dark-mode card scoping in index.css", () => {
  expect(indexCss).toContain("--color-user-bubble: var(--user-bubble);");
  expect(indexCss).toContain("--color-user-bubble-foreground: var(--user-bubble-foreground);");
  expect(indexCss).toContain("--user-bubble: var(--secondary);");
  expect(indexCss).toContain("--user-bubble-on-card: var(--border);");
  expect(indexCss).toMatch(/:where\(\.bg-card,\s*\.bg-popover\)\s*\{\s*--user-bubble:\s*var\(--user-bubble-on-card\);/);
  expect(indexCss).toMatch(/:where\(\.bg-background\)\s*\{\s*--user-bubble:\s*var\(--secondary\);/);
  expect(indexCss).toMatch(
    /:where\([^)]*\.bg-user-bubble[^)]*\)\s*\{\s*--muted-foreground:\s*var\(--supporting-text-strong\);/,
  );
});

it("uses --user-bubble for msg-flash so highlights stay visible on dark floating panels", () => {
  const start = appCss.indexOf("@keyframes msg-flash");
  expect(start).toBeGreaterThan(-1);
  const block = appCss.slice(start, appCss.indexOf("\n}", start));
  expect(block).toContain("var(--user-bubble)");
  expect(block).not.toContain("var(--secondary)");
});
