import { describe, expect, it } from "vitest";
import {
  changesView,
  collapseTextRuns,
  findSnapshot,
  interactiveView,
  mapSnapshotRefs,
  scopeSnapshot,
  snapshotRef,
  textView,
} from "../src/browser/snapshot-view.ts";

// A real page from page.ariaSnapshot({ mode: "ai" }), and the same page after the shop added a third item and the cart count changed.
const BEFORE = `- generic [active] [ref=e1]:
  - banner [ref=e2]:
    - navigation [ref=e3]:
      - link "Home" [ref=e4] [cursor=pointer]:
        - /url: /
      - link "About" [ref=e5] [cursor=pointer]:
        - /url: /about
  - main [ref=e6]:
    - heading "Shop" [level=1] [ref=e7]
    - paragraph [ref=e8]: Welcome to the shop. Lots of words here.
    - list [ref=e9]:
      - listitem [ref=e10]:
        - text: Apples
        - button "Add" [ref=e11]
      - listitem [ref=e12]:
        - text: Pears
        - button "Add" [ref=e13]
    - generic [ref=e14] [cursor=pointer]: Clickable div
    - generic [ref=e15]:
      - generic [ref=e16]:
        - text: Email
        - textbox "Email" [ref=e17]
      - combobox [ref=e18]:
        - option "A" [selected]
        - option "B"
      - checkbox "Agree" [ref=e19]
      - button "Go" [ref=e20]
    - group [ref=e21]:
      - generic "More" [ref=e22]
      - text: hidden
    - generic [ref=e23]: "Cart: 0"`;
const AFTER = `- generic [active] [ref=e1]:
  - banner [ref=e2]:
    - navigation [ref=e3]:
      - link "Home" [ref=e4] [cursor=pointer]:
        - /url: /
      - link "About" [ref=e5] [cursor=pointer]:
        - /url: /about
  - main [ref=e6]:
    - heading "Shop" [level=1] [ref=e7]
    - paragraph [ref=e8]: Welcome to the shop. Lots of words here.
    - list [ref=e9]:
      - listitem [ref=e10]:
        - text: Apples
        - button "Add" [ref=e11]
      - listitem [ref=e12]:
        - text: Pears
        - button "Add" [ref=e13]
      - listitem [ref=e24]:
        - text: Plums
        - button "Add" [ref=e25]
    - generic [ref=e14] [cursor=pointer]: Clickable div
    - generic [ref=e15]:
      - generic [ref=e16]:
        - text: Email
        - textbox "Email" [ref=e17]
      - combobox [ref=e18]:
        - option "A" [selected]
        - option "B"
      - checkbox "Agree" [ref=e19]
      - button "Go" [ref=e20]
    - group [ref=e21]:
      - generic "More" [ref=e22]
      - text: hidden
    - generic [ref=e23]: "Cart: 1"`;

it("rewrites only ref attributes and keeps a replaced frame's old and new refs distinct in changes", () => {
  const before = {
    generation: 1,
    prefixes: new Map([
      ["", "p1"],
      ["f3", "p2f3"],
    ]),
    raw: '- button "Main [ref=e9]" [ref=e1]\n- button "Old" [ref=f3e1]',
  };
  const after = {
    generation: 1,
    prefixes: new Map([
      ["", "p1"],
      ["f3", "p4f3"],
    ]),
    raw: '- button "Main [ref=e9]" [ref=e1]\n- button "New" [ref=f3e1]',
  };
  const scoped = (ref: string) => snapshotRef(after, ref);
  expect(mapSnapshotRefs(after.raw, scoped)).toBe('- button "Main [ref=e9]" [ref=p1e1]\n- button "New" [ref=p4f3e1]');
  const diff = changesView(before.raw, after.raw, (ref) => snapshotRef(before, ref), scoped);
  expect(diff).toMatchObject({ added: 1, changed: 0, removed: 1 });
  expect(mapSnapshotRefs(diff.text, scoped)).toBe('- button "New" [ref=p4f3e1] [new]\nRemoved: p2f3e1');
});

describe("interactiveView", () => {
  const view = interactiveView(BEFORE);
  it("keeps what can be acted on, with its /url and options", () => {
    for (const line of [
      '- link "Home" [ref=e4] [cursor=pointer]:',
      "  - /url: /about",
      '- textbox "Email" [ref=e17]',
      "- combobox [ref=e18]:",
      '- option "A" [selected]',
      '- option "B"',
      '- checkbox "Agree" [ref=e19]',
      '- button "Go" [ref=e20]',
      "- generic [ref=e14] [cursor=pointer]: Clickable div",
    ]) {
      expect(view).toContain(line);
    }
  });
  it("keeps the heading and the labels that tell the two Add buttons apart", () => {
    expect(view).toContain('- heading "Shop" [level=1] [ref=e7]');
    expect(view).toMatch(/- listitem \[ref=e10\]:\n\s+- text: Apples\n\s+- button "Add" \[ref=e11\]/);
    expect(view).toMatch(/- listitem \[ref=e12\]:\n\s+- text: Pears\n\s+- button "Add" \[ref=e13\]/);
    expect(view).toContain("- text: Email");
  });
  it("drops prose and what is only there to look at", () => {
    expect(view).not.toContain("Welcome to the shop");
    expect(view).not.toContain("e8]");
    expect(view).not.toContain("Cart: 0");
    expect(view).not.toContain("hidden");
    expect(view).not.toContain("e22");
  });
  it("collapses unnamed wrappers and keeps named landmarks", () => {
    for (const ref of ["e1]", "e15]", "e16]", "e21]"]) expect(view).not.toContain(ref);
    expect(view).toMatch(/^- banner \[ref=e2\]:\n {2}- navigation \[ref=e3\]:\n {4}- link "Home"/);
    // The form's children moved up to sit beside the list.
    expect(view).toContain('\n  - textbox "Email" [ref=e17]');
  });
  it("clips a long label", () => {
    const out = interactiveView(`- listitem [ref=e1]:\n  - text: ${"x".repeat(200)}\n  - button "Go" [ref=e2]`);
    expect(out.split("\n")[1]!.length).toBeLessThanOrEqual(2 + 80);
  });
  it("is empty when there is nothing to act on", () => {
    expect(interactiveView('- generic [ref=e1]:\n  - heading "Hi" [ref=e2]\n  - paragraph [ref=e3]: text')).toBe("");
    expect(interactiveView("")).toBe("");
  });
});

describe("changesView", () => {
  it("reports an added element with its subtree and a changed one, under their ancestors", () => {
    const r = changesView(BEFORE, AFTER);
    expect(r).toMatchObject({ added: 2, changed: 1, removed: 0 });
    expect(r.text).toBe(
      [
        "- generic [active] [ref=e1]:",
        "  - main [ref=e6]:",
        "    - list [ref=e9]:",
        "      - listitem [ref=e24] [new]:",
        "        - text: Plums",
        '        - button "Add" [ref=e25]',
        '    - generic [ref=e23] [changed]: "Cart: 1"',
      ].join("\n"),
    );
    expect(r.text).not.toContain("e11");
  });
  it("lists removed refs, capped", () => {
    const r = changesView('- list [ref=e1]:\n  - button "A" [ref=e2]\n  - button "B" [ref=e3]', "- list [ref=e1]:");
    expect(r).toMatchObject({ added: 0, changed: 0, removed: 2 });
    expect(r.text).toContain("Removed: e2, e3");
    const many = (n: number) => Array.from({ length: n }, (_, i) => `- button "b" [ref=e${i}]`).join("\n");
    expect(changesView(many(60), "").text).toContain(", … and 10 more");
  });
  it("sees a change in a ref-less child, but not a move", () => {
    const a = '- list [ref=e1]:\n  - link "x" [ref=e2]:\n    - /url: /a\n  - button "y" [ref=e3]';
    expect(changesView(a, a.replace("/a", "/b")).text).toContain('- link "x" [ref=e2] [changed]:\n    - /url: /b');
    const moved = '- list [ref=e1]:\n  - button "y" [ref=e3]\n  - link "x" [ref=e2]:\n    - /url: /a';
    expect(changesView(a, moved)).toEqual({ text: "", added: 0, changed: 0, removed: 0 });
  });
  it("is empty when nothing changed", () => {
    expect(changesView(BEFORE, BEFORE)).toEqual({ text: "", added: 0, changed: 0, removed: 0 });
  });

  it("does not count focus moving as a change", () => {
    const moved = BEFORE.replace("- generic [active] [ref=e1]:", "- generic [ref=e1]:").replace(
      '- button "Go" [ref=e20]',
      '- button "Go" [active] [ref=e20]',
    );
    expect(moved).not.toBe(BEFORE);
    expect(changesView(BEFORE, moved)).toEqual({ text: "", added: 0, changed: 0, removed: 0 });
  });
});

describe("textView", () => {
  const view = textView(BEFORE);

  it("reads as text: headings, prose, list entries on one line, links as Markdown", () => {
    expect(view).toContain("# Shop");
    expect(view).toContain("Welcome to the shop. Lots of words here.");
    expect(view).toContain("- Apples [button: Add] [ref=e11]");
    expect(view).toContain("[Home](/) [ref=e4]");
  });

  it("keeps refs only on what can be acted on", () => {
    expect(view).toContain('textbox "Email" [ref=e17]');
    expect(view).toContain('checkbox "Agree" [ref=e19]');
    expect(view).toContain("[Clickable div] [ref=e14]");
    expect(view).not.toContain("[ref=e8]"); // the paragraph
    expect(view).not.toContain("[ref=e1]");
    expect(view).toContain("Cart: 0");
  });

  it("is much shorter than the full snapshot", () => {
    expect(view.length).toBeLessThan(BEFORE.length * 0.6);
  });

  it("drops links without text that go nowhere", () => {
    expect(textView('- link [ref=e1] [cursor=pointer]:\n  - /url: "#"')).toBe("");
  });
});

describe("findSnapshot", () => {
  const filler = Array.from({ length: 1200 }, (_, i) => `    - paragraph "filler ${i} ${"x".repeat(24)}"`).join("\n");
  const LONG = [
    "- main [ref=e1]:",
    "  - region [ref=e2]:",
    filler,
    '  - iframe "Payment widget" [ref=e3]:',
    "    - generic [ref=f9e1]:",
    '      - button "Pay deposit now" [ref=f9e2]',
    '      - textbox "Card holder" [ref=f9e3]',
  ].join("\n");

  it("finds a match beyond 20,000 characters and inside a nested iframe on the first call", () => {
    const rawLength = LONG.length;
    expect(rawLength).toBeGreaterThan(20_000);
    expect(LONG.indexOf("Pay deposit now")).toBeGreaterThan(20_000);
    const found = findSnapshot(LONG, "pay deposit");
    expect(found.matches).toBe(1);
    expect(found.raw).toContain('- button "Pay deposit now" [ref=f9e2]');
    // Ancestors are kept so the agent sees where it lives, including the iframe.
    expect(found.raw).toContain('- iframe "Payment widget" [ref=e3]:');
    expect(found.raw).not.toContain("filler 1199");
  });

  it("matches ARIA roles and role= queries across the whole tree", () => {
    const role = findSnapshot(LONG, "button");
    expect(role.matches).toBe(1);
    expect(role.raw).toContain("Pay deposit now");
    const roleQuery = findSnapshot(LONG, "role=textbox");
    expect(roleQuery.matches).toBe(1);
    expect(roleQuery.raw).toContain('textbox "Card holder" [ref=f9e3]');
    expect(findSnapshot(LONG, "payment widget").raw).toContain("Payment widget");
    expect(findSnapshot(LONG, "certainly-not-here")).toEqual({ raw: "", matches: 0 });
  });

  it("never matches internal ref IDs, and does not dump unrelated children of a matching container", () => {
    const numbered = '- button "Checkout" [ref=e15]\n- button "Help" [ref=e150]';
    expect(findSnapshot(numbered, "15")).toEqual({ raw: "", matches: 0 });
    expect(findSnapshot(numbered, "ref")).toEqual({ raw: "", matches: 0 });
    expect(findSnapshot('- iframe "Widget" [ref=f1e1]:\n  - button "Inner" [ref=f1e2]', "f1")).toEqual({
      raw: "",
      matches: 0,
    });

    const filler = Array.from({ length: 1200 }, (_, i) => `  - paragraph "filler row ${i} ${"x".repeat(24)}"`).join(
      "\n",
    );
    const container = ['- main "Checkout" [ref=e1]:', filler, '  - button "Checkout now" [ref=e2]'].join("\n");
    const found = findSnapshot(container, "checkout");
    expect(found.matches).toBe(2);
    expect(found.raw).toContain('- main "Checkout" [ref=e1]:');
    expect(found.raw).toContain('- button "Checkout now" [ref=e2]');
    expect(found.raw).not.toContain("filler row 600");
    // Direct ref-less metadata (/url) is kept for a matched link.
    const link = findSnapshot('- link "Home" [ref=e1]:\n  - /url: /home', "home");
    expect(link.raw).toContain("- /url: /home");
  });
});

describe("scopeSnapshot", () => {
  const tree = `- main [ref=e1]:
  - navigation "Primary" [ref=e2]:
    - link "Home" [ref=e3]:
      - /url: /
    - link "Docs" [ref=e4]:
      - /url: /docs
  - region "Content" [ref=e5]:
    - heading "Welcome" [level=1] [ref=e6]
    - iframe "Embed" [ref=e7]:
      - button "Inner action" [ref=f2e1]
  - paragraph [ref=e8]: Footer prose`;

  const prefixes = new Map([
    ["", "p1"],
    ["f2", "p3f2"],
  ]);
  const exposedRef = (native: string) => snapshotRef({ prefixes }, native);

  it("scopes to a ref subtree, preserving nested iframe content and refs", () => {
    const result = scopeSnapshot(tree, "p1e7", { exposedRef });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.raw).toContain('- iframe "Embed" [ref=e7]:');
    expect(result.raw).toContain('- button "Inner action" [ref=f2e1]');
    expect(result.raw).not.toContain("Footer prose");
    expect(mapSnapshotRefs(result.raw, exposedRef)).toContain("[ref=p3f2e1]");
  });

  it("scopes cleanly to an ARIA landmark, with optional name and aliases", () => {
    const nav = scopeSnapshot(tree, "navigation");
    expect("error" in nav).toBe(false);
    if (!("error" in nav)) {
      expect(nav.raw).toContain('- link "Home" [ref=e3]');
      expect(nav.raw).not.toContain("Welcome");
    }
    const named = scopeSnapshot(tree, "region Content");
    expect("error" in named).toBe(false);
    if (!("error" in named)) expect(named.raw).toContain('heading "Welcome"');
    const alias = scopeSnapshot(tree, "nav");
    expect("error" in alias).toBe(false);
  });

  it("does not duplicate a nested matching landmark", () => {
    const nested = `- main [ref=e1]:
  - region "Outer" [ref=e2]:
    - heading "Outer heading" [ref=e3]
    - region "Inner" [ref=e4]:
      - heading "Inner heading" [ref=e5]`;
    const result = scopeSnapshot(nested, "region");
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.raw.match(/heading "Inner heading"/g)).toHaveLength(1);
    expect(result.raw.match(/heading "Outer heading"/g)).toHaveLength(1);
  });

  it("rejects unknown refs and landmarks clearly", () => {
    const badRef = scopeSnapshot(tree, "p1e999", { exposedRef });
    expect(badRef).toEqual({ error: expect.stringContaining('No element with ref "p1e999"') });
    const missing = scopeSnapshot(tree.replace("- main [ref=e1]:", "- generic [ref=e1]:"), "main");
    expect(missing).toEqual({ error: expect.stringContaining('No ARIA landmark matching "main"') });
    const nonsense = scopeSnapshot(tree, "not-a-landmark");
    expect(nonsense).toEqual({ error: expect.stringContaining("No ARIA landmark matching") });
  });
});

describe("collapseTextRuns", () => {
  it("annotates omitted plain-text blocks and leaves short runs unchanged", () => {
    const lines = ["- generic [ref=e1]:", ...Array.from({ length: 75 }, (_, i) => `  - text: line ${i}`)];
    const raw = lines.join("\n");
    const collapsed = collapseTextRuns(raw, 60);
    expect(collapsed.omitted).toBe(15);
    expect(collapsed.raw).toContain("- text: line 59");
    expect(collapsed.raw).not.toContain("- text: line 74");
    expect(collapsed.raw).toContain("15 more text blocks omitted");
    const small = "- generic [ref=e1]:\n  - text: one\n  - text: two";
    expect(collapseTextRuns(small, 60)).toEqual({ raw: small, omitted: 0 });
  });

  it("collapses root-level text runs too", () => {
    const raw = Array.from({ length: 70 }, (_, i) => `- text: root ${i}`).join("\n");
    const collapsed = collapseTextRuns(raw, 60);
    expect(collapsed.omitted).toBe(10);
    expect(collapsed.raw).toContain("- text: root 0");
    expect(collapsed.raw).not.toContain("- text: root 69");
    expect(collapsed.raw).toContain("10 more text blocks omitted");
  });
});
