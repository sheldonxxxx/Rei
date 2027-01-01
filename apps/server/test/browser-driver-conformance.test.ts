// What every browser driver promises the browser service: CdpBrowserDriver (the browser container, through
// playwright-core) and DirectCdpDriver (a lent browser's tabs over raw CDP) run the same scenarios here. A behaviour
// one driver needs alone stays in its own test file. Against a real Chromium: set REI_BROWSER_CDP to its DevTools
// endpoint, or run `npm run test:browser-drivers`, which starts a headless Chrome or Chromium. Skipped otherwise.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BrowserDriver, DriverEvent } from "../src/browser/driver.ts";
import { mapSnapshotRefs, snapshotRef } from "../src/browser/snapshot-view.ts";
import { CdpBrowserDriver } from "../src/node/browser-cdp.ts";
import { DirectCdpDriver } from "../src/node/direct-cdp-driver.ts";
import { nullLogger } from "../src/util/log.ts";
import { ACTION_FAILURES, serveBrowserFixtures } from "./fixtures/browser.ts";
import { ChromiumTabSource } from "./fixtures/chromium-tab-source.ts";

const ENDPOINT = process.env.REI_BROWSER_CDP;

const PAGE = `<!doctype html><title>start</title><body style="margin:0">
<h1>Hello</h1>
<form onsubmit="document.title='submitted';return false">
  <input id=name aria-label="Name" oninput="document.title='typed:'+this.value" style="position:fixed;left:10px;top:200px;width:300px;height:30px">
  <select id=s aria-label="Colour" onchange="document.title='picked:'+this.value" style="position:fixed;left:10px;top:260px;width:200px;height:30px"><option value=r>Red</option><option value=g>Green</option></select>
  <button type=submit>Send</button>
</form>
<button onclick="document.title='clicked:'+event.isTrusted">Go</button>
<input type=password aria-label="Secret">
<a href="http://other.test/x">Out</a>
<button onclick="alert('hi');document.title='after alert'">Alert</button>
<button onclick="window.open('http://popup.test/')">Pop</button>
<button style="position:fixed;left:700px;top:100px;width:100px;height:40px" onclick="document.title='asked:'+confirm('sure?')">Ask</button>
</body>`;
const URL_A = `data:text/html;charset=utf-8,${encodeURIComponent(PAGE)}`;
const URL_B = `data:text/html;charset=utf-8,${encodeURIComponent("<title>second</title>second")}`;
const URL_FAILURES = `data:text/html;charset=utf-8,${encodeURIComponent(ACTION_FAILURES)}`;

const ref = (snapshot: string, role: string, name: string): string => {
  const line = snapshot.split("\n").find((line) => line.trimStart().startsWith(`- ${role} "${name}"`));
  const m = /\[ref=(p\d+(?:f\d+)?e\d+)\]/.exec(line ?? "");
  if (!m) throw new Error(`no ${role} ${name} in\n${snapshot}`);
  return m[1]!;
};
const until = async (fn: () => boolean | Promise<boolean>, ms = 5_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("timed out waiting");
};

interface Subject {
  name: string;
  start: () => { driver: BrowserDriver; stop: () => Promise<void> };
}

const subjects: Subject[] = [
  {
    name: "CdpBrowserDriver",
    start: () => {
      const driver = new CdpBrowserDriver({ endpoint: ENDPOINT!, log: nullLogger });
      return { driver, stop: () => driver.close() };
    },
  },
  {
    name: "DirectCdpDriver",
    start: () => {
      // A real Chrome extension's chrome.debugger rejects Browser/Page.setDownloadBehavior.
      const source = new ChromiumTabSource(ENDPOINT!, { rejectDownloadBehavior: true });
      const driver = new DirectCdpDriver({ source, humanInput: () => false, log: nullLogger });
      return {
        driver,
        stop: async () => {
          await driver.close().catch(() => undefined);
          await source.dispose().catch(() => undefined);
        },
      };
    },
  },
];

describe.skipIf(!ENDPOINT).each(subjects)("$name against a real Chromium", (subject) => {
  let driver: BrowserDriver;
  let stop: () => Promise<void>;
  let fixtures: Awaited<ReturnType<typeof serveBrowserFixtures>>;
  const events: DriverEvent[] = [];
  const title = async (key = "a") => (await driver.pageInfo(key)).title;
  const snapshot = async (key = "a") => {
    const raw = await driver.snapshot(key);
    return mapSnapshotRefs(raw.raw, (r) => snapshotRef(raw, r));
  };

  beforeAll(async () => {
    fixtures = await serveBrowserFixtures();
    ({ driver, stop } = subject.start());
    driver.onEvent((event) => events.push(event));
    await driver.openWindow("a");
  });
  afterAll(async () => {
    await driver.closeWindow("a").catch(() => undefined);
    await stop();
    await fixtures.close();
  });

  it("acts by ref: a trusted click, describe, type, select, submit, and refuses stale or malformed refs", async () => {
    expect(driver.hasWindow("a")).toBe(true);
    await driver.goto("a", URL_A);
    const snap = await snapshot();
    expect(snap).toContain("Hello");
    const go = ref(snap, "button", "Go");
    await driver.click("a", go);
    expect(await title()).toBe("clicked:true");
    expect(await driver.describe("a", ref(snap, "button", "Send"))).toMatchObject({ role: "button", name: "Send" });
    expect(await driver.describe("a", ref(snap, "link", "Out"))).toMatchObject({ role: "link", name: "Out" });
    expect(await driver.describe("a", ref(snap, "textbox", "Secret"))).toMatchObject({
      type: "password",
      editable: true,
    });
    await driver.type("a", ref(snap, "textbox", "Name"), "Ada", false);
    expect(await title()).toBe("typed:Ada");
    await driver.select("a", ref(snap, "combobox", "Colour"), ["g"]);
    expect(await title()).toBe("picked:g");
    await driver.type("a", ref(snap, "textbox", "Name"), "Bob", true);
    await until(async () => (await title()) === "submitted");
    await expect(driver.click("a", go.replace(/e\d+$/, "e99999"))).rejects.toMatchObject({
      failure: { reason: "stale" },
    });
    await expect(driver.click("a", "x; y")).rejects.toThrow(/ref/);
  });

  it("goes back, and says when there is nothing to go back to", async () => {
    await driver.goto("a", URL_A);
    await driver.goto("a", URL_B);
    expect(await driver.back("a")).toBe(true);
    expect(await title()).toBe("start");
    await driver.openWindow("c");
    try {
      expect(await driver.back("c")).toBe(false);
    } finally {
      await driver.closeWindow("c");
    }
  });

  it("answers dialogs by itself, or waits for the user in a takeover", async () => {
    await driver.goto("a", URL_A);
    events.length = 0;
    await driver.click("a", ref(await snapshot(), "button", "Alert"));
    expect(events).toContainEqual(
      expect.objectContaining({ type: "dialog", kind: "alert", handled: true, accepted: true }),
    );
    expect(await title()).toBe("after alert");
    await driver.goto("a", URL_A);
    driver.setDialogMode("a", "ask");
    try {
      events.length = 0;
      await driver.input("a", { type: "mouse", action: "down", x: 720, y: 110, button: "left", clickCount: 1 });
      await driver.input("a", { type: "mouse", action: "up", x: 720, y: 110, button: "left", clickCount: 1 });
      await until(() => events.some((event) => event.type === "dialog"));
      expect(events).toContainEqual(
        expect.objectContaining({ type: "dialog", kind: "confirm", message: "sure?", handled: false }),
      );
      await driver.handleDialog("a", true);
      await until(async () => (await title()) === "asked:true");
    } finally {
      driver.setDialogMode("a", "auto");
    }
  });

  it("closes pages the page opens and keeps its own window", async () => {
    await driver.goto("a", URL_A);
    events.length = 0;
    await driver.click("a", ref(await snapshot(), "button", "Pop"));
    await until(() => events.some((event) => event.type === "popup"));
    expect(driver.hasWindow("a")).toBe(true);
  });

  it("refuses navigations the guard refuses, and lets them through when it is lifted", async () => {
    events.length = 0;
    driver.setNavigationGuard("a", (url) => url.hostname !== "blocked.test");
    try {
      await expect(driver.goto("a", "http://blocked.test/")).rejects.toThrow(/blocked/);
      expect(events).toContainEqual({ type: "blocked", key: "a", host: "blocked.test" });
    } finally {
      driver.setNavigationGuard("a", null);
    }
    await driver.goto("a", URL_B);
    expect(await title()).toBe("second");
  });

  it.each([
    ["Submit", { reason: "covered", coveringElement: '<div#notice.cookie-banner.visible "We use cookies">' }],
    ["Hide me", { reason: "hidden" }],
    ["Disabled", { reason: "disabled" }],
  ])("reports why it could not click %s", async (name, failure) => {
    await driver.goto("a", URL_FAILURES);
    const snap = await snapshot();
    if (name === "Hide me") await driver.click("a", ref(snap, "button", "Hide button"));
    await expect(driver.click("a", ref(snap, "button", name))).rejects.toMatchObject({ failure });
  });

  it("lists the actual option labels when none match", async () => {
    await driver.goto("a", URL_FAILURES);
    const size = ref(await snapshot(), "combobox", "Size");
    await expect(driver.select("a", size, ["Tall"])).rejects.toMatchObject({
      failure: { reason: "options-not-found", labels: ["Small", "Medium", "Large"] },
    });
  });

  it("loads a fresh document on Back and rejects refs from the previous visit", async () => {
    await driver.goto("a", `${fixtures.origin}/refs`);
    const snap = await snapshot();
    const first = ref(snap, "button", "Main action [ref=e99]");
    const child = ref(snap, "button", "Old frame action");
    expect(first).toMatch(/^p\d+e\d+$/);
    expect(child).toMatch(/^p\d+f\d+e\d+$/);
    await driver.click("a", ref(snap, "button", "Fresh document marker"));
    expect(await snapshot()).not.toContain("Fresh document marker");
    await driver.goto("a", `${fixtures.origin}/refs/next`);
    await snapshot();
    await expect(driver.click("a", first)).rejects.toMatchObject({ failure: { reason: "earlier-page" } });
    expect(await driver.back("a")).toBe(true);
    const returned = await snapshot();
    expect(returned).toContain('button "Fresh document marker"');
    const freshMain = ref(returned, "button", "Main action [ref=e99]");
    expect(freshMain).not.toBe(first);
    expect(ref(returned, "button", "Old frame action")).not.toBe(child);
    await expect(driver.describe("a", first)).rejects.toMatchObject({ failure: { reason: "earlier-page" } });
    await driver.click("a", freshMain);
    expect(await title()).toBe("main clicked");
  });

  it("keeps refs on history.pushState", async () => {
    await driver.goto("a", `${fixtures.origin}/refs`);
    const snap = await snapshot();
    await driver.click("a", ref(snap, "button", "Push state"));
    expect((await driver.pageInfo("a")).url).toBe(`${fixtures.origin}/refs?next`);
    expect(ref(await snapshot(), "button", "Main action [ref=e99]")).toBe(ref(snap, "button", "Main action [ref=e99]"));
  });

  it("rejects the old ref when an iframe loads another document with the same native ref", async () => {
    await driver.goto("a", `${fixtures.origin}/refs`);
    const snap = await snapshot();
    const old = ref(snap, "button", "Old frame action");
    await driver.click("a", ref(snap, "button", "Change iframe"));
    await until(async () => (await title()) === "Child two");
    const next = ref(await snapshot(), "button", "New frame action");
    expect(next.replace(/^p\d+/, "")).toBe(old.replace(/^p\d+/, ""));
    expect(next).not.toBe(old);
    await expect(driver.click("a", old)).rejects.toMatchObject({ failure: { reason: "earlier-page" } });
    expect(await title()).toBe("Child two");
    await driver.click("a", next);
    expect(await title()).toBe("child clicked");
  });

  it("keeps main-page and sibling-frame refs through an iframe navigation", async () => {
    await driver.goto("a", `${fixtures.origin}/refs`);
    const snap = await snapshot();
    const main = ref(snap, "button", "Main action [ref=e99]");
    const sibling = ref(snap, "button", "Stable frame action");
    await driver.click("a", ref(snap, "button", "Change iframe"));
    await until(async () => (await title()) === "Child two");
    // No snapshot in between: the original ref still acts on the main page.
    await driver.click("a", main);
    expect(await title()).toBe("main clicked");
    const after = await snapshot();
    expect(ref(after, "button", "Main action [ref=e99]")).toBe(main);
    expect(ref(after, "button", "Stable frame action")).toBe(sibling);
  });

  it("waits for DOM quiet before the first snapshot of a newly loaded document", async () => {
    await driver.goto("a", `${fixtures.origin}/hydrate`);
    expect(await snapshot()).toContain("Hydrated result");
    expect(await title()).toBe("Hydrated");
  });

  it.each(["click", "Enter", "type and submit"])(
    "settles the main page after %s starts a delayed navigation",
    async (action) => {
      await driver.goto("a", `${fixtures.origin}/settle`);
      const snap = await snapshot();
      const search = ref(snap, "textbox", "Search");
      if (action === "click") {
        await driver.click("a", ref(snap, "link", "Delayed link"));
      } else if (action === "Enter") {
        await driver.click("a", search);
        await driver.press("a", "Enter");
      } else {
        await driver.type("a", search, "Rei", true);
      }
      const result = await snapshot();
      expect(result).toContain('heading "Settled result"');
      expect(result).toContain("Resource loaded");
    },
  );

  it("returns a click that changes nothing without waiting out the navigation window", async () => {
    await driver.goto("a", `${fixtures.origin}/settle`);
    const noop = ref(await snapshot(), "button", "No change");
    const start = performance.now();
    await driver.click("a", noop);
    // A generous bound: the settle window after a click is short, but a loaded CI machine is slow.
    expect(performance.now() - start).toBeLessThan(5_000);
    expect(await title()).toBe("Before navigation");
  });

  it("waits for text to appear or disappear and for a ref to become enabled", async () => {
    await driver.goto("a", `${fixtures.origin}/waiting`);
    const snap = await snapshot();
    const confirm = ref(snap, "button", "Confirm order");
    expect(await driver.wait("a", { target: "ref", value: confirm, gone: false }, 100)).toBe(false);
    await driver.click("a", ref(snap, "button", "Prepare order"));
    await expect(
      Promise.all([
        driver.wait("a", { target: "text", value: "Order placed", gone: false }, 3_000),
        driver.wait("a", { target: "text", value: "Preparing order", gone: true }, 3_000),
        driver.wait("a", { target: "ref", value: confirm, gone: false }, 3_000),
      ]),
    ).resolves.toEqual([true, true, true]);
    expect(await snapshot()).toContain("Order placed");
    expect(await driver.wait("a", { target: "text", value: "Not in the fixture", gone: false }, 100)).toBe(false);
  });

  it("compares waited text as read: case, white space, button values and shadow content, but nothing hidden", async () => {
    await driver.goto("a", `${fixtures.origin}/wait-text`);
    const shows = (value: string) => driver.wait("a", { target: "text", value, gone: false }, 150);
    for (const text of ["your order is placed", "PAY NOW", "shadow parcel"]) expect(await shows(text), text).toBe(true);
    for (const text of ["hidden note", "framed secret", "shadow hidden", "styled"])
      expect(await shows(text), text).toBe(false);
    expect(await driver.wait("a", { target: "text", value: "Your order", gone: true }, 150)).toBe(false);
  });

  it("matches * in an address to anything, slashes included, and ? to itself", async () => {
    await driver.goto("a", `${fixtures.origin}/refs/next?step=done`);
    const at = (value: string) => driver.wait("a", { target: "url", value, gone: false }, 100);
    expect(await at(`${fixtures.origin}/*`)).toBe(true);
    expect(await at("*/refs/next?step=*")).toBe(true);
    expect(await at("*/refs/*?next")).toBe(false);
    expect(await at("/refs/next")).toBe(true);
    expect(await at("*/refs")).toBe(false);
  });

  it("clicks and hovers inside a frame of another site below the fold and inside a scrolled box", async () => {
    for (const [action, title_] of [
      ["click", "inner clicked"],
      ["hover", "inner hovered"],
    ] as const) {
      await driver.goto("a", `${fixtures.origin}/far-frame`);
      await until(async () => (await snapshot()).includes('button "Inner"'));
      await driver[action]("a", ref(await snapshot(), "button", "Inner"));
      await until(async () => (await title()) === title_);
    }
  });

  it("says what covers a frame in the page around it, and clicks once that is gone", async () => {
    await driver.goto("a", `${fixtures.origin}/covered-frame`);
    await until(async () => (await snapshot()).includes('button "Inner"'));
    const snap = await snapshot();
    const inner = ref(snap, "button", "Inner");
    await expect(driver.click("a", inner)).rejects.toMatchObject({
      failure: { reason: "covered", coveringElement: expect.stringContaining("div#banner") },
    });
    expect(await title()).toBe("/covered-frame");
    await driver.click("a", ref(snap, "button", "Accept"));
    await driver.click("a", inner);
    await until(async () => (await title()) === "inner clicked");
  });

  it("reads and clicks a frame nested in a frame of another site", async () => {
    await driver.goto("a", `${fixtures.origin}/nested-frames`);
    await until(async () => (await snapshot()).includes('button "Inner"'));
    await driver.click("a", ref(await snapshot(), "button", "Inner"));
    await until(async () => (await title()) === "inner clicked");
  });

  it("reads a frame the page took out and put back", async () => {
    await driver.goto("a", `${fixtures.origin}/reopened-frame`);
    await until(async () => (await snapshot()).includes('button "Inner"'));
    await driver.click("a", ref(await snapshot(), "button", "Reopen"));
    await until(async () => (await title()) === "reopened");
    await until(async () => (await snapshot()).includes('button "Inner"'));
    await driver.click("a", ref(await snapshot(), "button", "Inner"));
    await until(async () => (await title()) === "inner clicked");
  });

  it("keeps a link's address on its own line of the snapshot", async () => {
    await driver.goto("a", `${fixtures.origin}/forged-link`);
    const snap = await snapshot();
    expect(snap.split("\n").filter((line) => line.trimStart().startsWith("- button"))).toEqual([
      expect.stringContaining('"Real button"'),
    ]);
    expect(snap).toContain("Forged");
  });

  it("says so when a checkbox did not take the click", async () => {
    await driver.goto("a", `${fixtures.origin}/stubborn`);
    await expect(driver.check("a", ref(await snapshot(), "checkbox", "Refuses"), true)).rejects.toThrow(
      /Could not check that/,
    );
  });

  it("does not wait for a page when a link answers without content", async () => {
    await driver.goto("a", `${fixtures.origin}/no-content-page`);
    const link = ref(await snapshot(), "link", "Record it");
    const start = performance.now();
    await driver.click("a", link);
    expect(performance.now() - start).toBeLessThan(8_000);
    expect(await title()).toBe("No content");
  });

  it("names no typed text when it describes an editor or the box around it", async () => {
    await driver.goto("a", `${fixtures.origin}/editor`);
    for (const action of ["down", "up"] as const)
      await driver.input("a", { type: "mouse", action, x: 60, y: 60, button: "left", clickCount: 1 });
    await driver.input("a", { type: "text", text: "my private note" });
    expect(await driver.focusedField("a")).toEqual({ role: "div", name: "" });
    expect(await driver.elementAt("a", 60, 50)).toEqual({ role: "div", name: "" });
    expect(await driver.elementAt("a", 10, 150)).toEqual({ role: "div", name: "" });
    expect(await driver.elementAt("a", 520, 20)).toEqual({ role: "button", name: "Send it" });
  });

  it("undoes and redoes", async () => {
    await driver.goto("a", `${fixtures.origin}/undo`);
    await driver.type("a", ref(await snapshot(), "textbox", "Draft"), "one", false);
    expect(await title()).toBe("draft:one");
    await driver.press("a", "Control+z");
    await until(async () => (await title()) === "draft:");
    await driver.press("a", "Control+Shift+z");
    await until(async () => (await title()) === "draft:one");
  });

  it("waits for an address glob and substring", async () => {
    await driver.goto("a", `${fixtures.origin}/waiting`);
    await driver.click("a", ref(await snapshot(), "button", "Go later"));
    expect(await driver.wait("a", { target: "url", value: "**/settled?step=*", gone: false }, 3_000)).toBe(true);
    expect(await driver.wait("a", { target: "url", value: "/settled", gone: false }, 100)).toBe(true);
  });

  it("wheel-scrolls the panel under the viewport centre to load more rows, and scrolls a ref into view", async () => {
    await driver.goto("a", `${fixtures.origin}/feed`);
    expect(await snapshot()).not.toContain("More rows loaded");
    await driver.scroll("a", { direction: "down", pages: 1 });
    expect(await snapshot()).toContain("More rows loaded");
    await driver.scroll("a", { direction: "up", pages: 2 });
    await until(async () => (await title()) === "Top of feed");
    await driver.scroll("a", { ref: ref(await snapshot(), "button", "Last row") });
    expect(await title()).toBe("Scrolled feed");
  });

  it("hovers to open both CSS and JavaScript menus", async () => {
    await driver.goto("a", `${fixtures.origin}/controls`);
    const before = await snapshot();
    expect(before).not.toContain("menu item");
    await driver.hover("a", ref(before, "button", "CSS trigger"));
    const css = await snapshot();
    expect(css).toContain('button "CSS menu item"');
    await driver.hover("a", ref(css, "button", "JS trigger"));
    expect(await snapshot()).toContain('button "JS menu item"');
  });

  it("sets checkboxes idempotently, selects radios and sets switches", async () => {
    await driver.goto("a", `${fixtures.origin}/controls`);
    const before = await snapshot();
    const box = ref(before, "checkbox", "Remember me");
    expect(await driver.check("a", box, true)).toBe(false);
    expect(await driver.check("a", box, true)).toBe(true);
    expect(await title()).toBe("1");
    expect(await driver.check("a", box, false)).toBe(false);
    expect(await driver.check("a", box, false)).toBe(true);
    expect(await title()).toBe("2");
    for (const name of ["Red", "Blue"]) {
      await expect(driver.check("a", ref(before, "radio", name), false)).rejects.toMatchObject({
        failure: { reason: "radio-uncheck" },
      });
    }
    const blue = ref(before, "radio", "Blue");
    expect(await driver.check("a", blue, true)).toBe(false);
    expect(await driver.check("a", blue, true)).toBe(true);
    expect(await driver.check("a", ref(before, "switch", "Notifications"), true)).toBe(false);
    expect(await snapshot()).toMatch(/switch "Notifications"[^\n]*\[checked\]/);
    await expect(driver.check("a", ref(before, "button", "JS trigger"), true)).rejects.toMatchObject({
      failure: { reason: "not-checkable" },
    });
  });
});
