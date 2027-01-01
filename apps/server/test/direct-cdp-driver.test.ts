// DirectCdpDriver against a real Chromium's tabs (no playwright-core, no Runtime.enable). Opt in with REI_BROWSER_CDP.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DriverEvent } from "../src/browser/driver.ts";
import { fieldRefusal } from "../src/browser/effects.ts";
import { mapSnapshotRefs, snapshotRef } from "../src/browser/snapshot-view.ts";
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
<div id=pad style="position:fixed;left:400px;top:100px;width:200px;height:100px;background:#c00" onmousedown="document.title='down:'+event.buttons" onmousemove="document.title='move:'+event.buttons" onclick="document.title='padclick:'+event.isTrusted;this.style.background=this.style.background==='rgb(0, 204, 0)'?'#c00':'#0c0'"></div>
</body>`;
const URL_A = `data:text/html;charset=utf-8,${encodeURIComponent(PAGE)}`;
const URL_B = `data:text/html;charset=utf-8,${encodeURIComponent("<title>second</title>second")}`;
const URL_C = `data:text/html;charset=utf-8,${encodeURIComponent(
  "<title>c</title><button>Hit</button><script>new MutationObserver(()=>{document.title='kids:'+document.documentElement.childElementCount}).observe(document.documentElement,{childList:true})</script>",
)}`;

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

describe.skipIf(!ENDPOINT)("DirectCdpDriver against real Chromium tabs", () => {
  let fixtures: Awaited<ReturnType<typeof serveBrowserFixtures>>;
  let source: ChromiumTabSource;
  let driver: DirectCdpDriver;
  let humanInput = false;
  let runtimeEnableCount = 0;
  const events: DriverEvent[] = [];
  const title = async (key: string) => (await driver.pageInfo(key)).title;
  const snapshot = async (key: string) => {
    const raw = await driver.snapshot(key);
    return mapSnapshotRefs(raw.raw, (r) => snapshotRef(raw, r));
  };
  const downloadFor = async (key: string, mark: number, ms = 10_000) => {
    await until(() => events.slice(mark).some((event) => event.type === "download" && event.key === key), ms);
    const done = events.slice(mark).find((event) => event.type === "download" && event.key === key);
    if (done?.type !== "download") throw new Error("missing download event");
    return done;
  };
  const bytesOf = (event: Extract<DriverEvent, { type: "download" }>) =>
    new TextDecoder().decode(event.file ?? new Uint8Array());

  beforeAll(async () => {
    fixtures = await serveBrowserFixtures();
    source = new ChromiumTabSource(ENDPOINT!, { rejectDownloadBehavior: true });
    const send = source.send.bind(source);
    source.send = (tabId, method, params, sessionId) => {
      if (method === "Runtime.enable") runtimeEnableCount++;
      return send(tabId, method, params, sessionId);
    };
    driver = new DirectCdpDriver({ source, humanInput: () => humanInput, log: nullLogger });
    driver.onEvent((event) => events.push(event));
  });
  afterAll(async () => {
    expect(runtimeEnableCount).toBe(0);
    await driver.close().catch(() => undefined);
    await source.dispose().catch(() => undefined);
    await fixtures.close();
  });

  it("opens, snapshots, clicks, types, selects, checks, presses, describes and goes back", async () => {
    await driver.openWindow("a");
    expect(driver.hasWindow("a")).toBe(true);
    await driver.goto("a", URL_A);
    const snap = await snapshot("a");
    expect(snap).toContain("Hello");
    const go = ref(snap, "button", "Go");
    await driver.click("a", go);
    expect(await title("a")).toBe("clicked:true");
    expect(await driver.describe("a", ref(snap, "button", "Send"))).toMatchObject({ role: "button", name: "Send" });
    expect(await driver.describe("a", ref(snap, "link", "Out"))).toMatchObject({ role: "link", name: "Out" });
    expect(await driver.describe("a", ref(snap, "textbox", "Secret"))).toMatchObject({
      type: "password",
      editable: true,
    });
    await driver.type("a", ref(snap, "textbox", "Name"), "Ada", false);
    expect(await title("a")).toBe("typed:Ada");
    await driver.select("a", ref(snap, "combobox", "Colour"), ["g"]);
    expect(await title("a")).toBe("picked:g");
    await driver.type("a", ref(snap, "textbox", "Name"), "Bob", true);
    await until(async () => (await title("a")) === "submitted");
    await expect(driver.click("a", go.replace(/e\d+$/, "e99999"))).rejects.toMatchObject({
      failure: { reason: "stale" },
    });
    await expect(driver.click("a", "x; y")).rejects.toThrow(/ref/);

    await driver.goto("a", URL_B);
    expect(await driver.back("a")).toBe(true);
    expect(await title("a")).toBe("start");
    await driver.openWindow("b");
    expect(await driver.back("b")).toBe(false);
    await driver.closeWindow("b");
  });

  it("uploads in-memory files through an input, a dynamic chooser and showOpenFilePicker", async () => {
    const key = "upload-test";
    await driver.openWindow(key);
    try {
      const url = `${fixtures.origin}/upload`;
      await driver.goto(key, url);
      const snap = await snapshot(key);
      const direct = ref(snap, "button", "Direct file");
      const button = ref(snap, "button", "Choose file");
      const native = ref(snap, "button", "Open drawing");
      const directTarget = await driver.uploadTarget(key, direct);
      const chooserTarget = await driver.uploadTarget(key, button);
      const nativeTarget = await driver.uploadTarget(key, native);
      expect(directTarget).toMatchObject({ kind: "input", frameUrl: url });
      expect(chooserTarget).toMatchObject({ kind: "chooser", frameUrl: url });
      expect(nativeTarget).toMatchObject({ kind: "chooser", frameUrl: url });
      const file = (name: string, contents: string, media = "text/plain") => ({
        name,
        mediaType: media,
        bytes: new TextEncoder().encode(contents),
      });
      const notes = () => events.filter((event) => event.type === "note").length;
      const before = notes();
      await driver.click(key, button);
      expect(notes()).toBe(before + 1);
      await driver.upload(key, direct, directTarget, file("direct.txt", "direct payload"), () => {});
      await until(async () => (await title(key)) === "direct.txt|text/plain|direct payload");
      await driver.upload(key, button, chooserTarget, file("chooser.txt", "chooser payload"), () => {});
      await until(async () => (await title(key)) === "chooser.txt|text/plain|chooser payload");
      expect(notes()).toBe(before + 1);

      const drawing = file("drawing.json", "{}", "application/json");
      let checks = 0;
      await expect(
        driver.upload(key, native, nativeTarget, drawing, () => {
          if (++checks === 3) throw new Error("Approval was revoked.");
        }),
      ).rejects.toThrow("Approval was revoked.");
      await until(async () => (await title(key)) === "AbortError");
      await driver.upload(key, native, nativeTarget, drawing, () => {});
      await until(async () => (await title(key)) === "drawing.json|application/json|{}|native handle");

      await driver.goto(key, url);
      await expect(
        driver.upload(key, direct, directTarget, file("stale.txt", "stale"), () => {}),
      ).rejects.toMatchObject({ failure: { reason: "earlier-page" } });
    } finally {
      await driver.closeWindow(key);
    }
  });

  it("takes annotated screenshots, cleans up the overlay, and keeps refs usable", async () => {
    const shot = await driver.screenshot("a");
    expect(Buffer.from(shot.data, "base64").subarray(0, 2).toString("hex")).toBe("ffd8");
    await driver.goto("a", URL_A);
    const annotated = await driver.screenshot("a", { annotate: true });
    const labels = annotated.labels ?? [];
    expect(labels.find((l) => l.role === "button" && l.name === "Go")).toBeDefined();
    expect(labels.find((l) => l.role === "textbox" && l.name === "Name")).toBeDefined();
    await driver.click("a", labels.find((l) => l.role === "button" && l.name === "Go")!.ref);
    expect(await title("a")).toBe("clicked:true");
    await driver.goto("a", URL_C);
    const tagged = await driver.screenshot("a", { annotate: true });
    expect(tagged.labels).toContainEqual(expect.objectContaining({ role: "button", name: "Hit" }));
    await until(async () => (await title("a")) === "kids:2");
  });

  it("answers dialogs automatically or waits for the user, and closes popups", async () => {
    await driver.goto("a", URL_A);
    let snap = await snapshot("a");
    events.length = 0;
    await driver.click("a", ref(snap, "button", "Alert"));
    expect(events).toContainEqual(
      expect.objectContaining({ type: "dialog", kind: "alert", handled: true, accepted: true }),
    );
    expect(await title("a")).toBe("after alert");
    await driver.goto("a", URL_A);
    driver.setDialogMode("a", "ask");
    events.length = 0;
    await driver.input("a", { type: "mouse", action: "down", x: 720, y: 110, button: "left", clickCount: 1 });
    await driver.input("a", { type: "mouse", action: "up", x: 720, y: 110, button: "left", clickCount: 1 });
    expect(events).toContainEqual(
      expect.objectContaining({ type: "dialog", kind: "confirm", message: "sure?", handled: false }),
    );
    await driver.handleDialog("a", true);
    await until(async () => (await title("a")) === "asked:true");
    driver.setDialogMode("a", "auto");

    snap = await snapshot("a");
    events.length = 0;
    await driver.click("a", ref(snap, "button", "Pop"));
    await until(() => events.some((e) => e.type === "popup"));
    expect(driver.hasWindow("a")).toBe(true);
  });

  it("maps takeover pointer and keyboard input and offers selects", async () => {
    await driver.goto("a", URL_A);
    await driver.input("a", { type: "mouse", action: "move", x: 450, y: 150, button: "left", clickCount: 0 });
    await until(async () => (await title("a")) === "move:0");
    await driver.input("a", { type: "mouse", action: "down", x: 450, y: 150, button: "left", clickCount: 1 });
    expect(await title("a")).toBe("down:1");
    await driver.input("a", { type: "mouse", action: "up", x: 450, y: 150, button: "left", clickCount: 1 });
    expect(await title("a")).toBe("padclick:true");
    for (const [x, y] of [[100, 215]] as const) {
      await driver.input("a", { type: "mouse", action: "down", x, y, button: "left", clickCount: 1 });
      await driver.input("a", { type: "mouse", action: "up", x, y, button: "left", clickCount: 1 });
    }
    await driver.input("a", { type: "key", action: "down", key: "a", code: "KeyA", text: "a", modifiers: 0 });
    await driver.input("a", { type: "key", action: "up", key: "a", code: "KeyA", modifiers: 0 });
    await driver.input("a", { type: "key", action: "down", key: " ", code: "Space", text: " ", modifiers: 0 });
    await driver.input("a", { type: "key", action: "up", key: " ", code: "Space", modifiers: 0 });
    await driver.input("a", { type: "text", text: "你好" });
    expect(await title("a")).toBe("typed:a 你好");
    expect(await driver.focusedField("a")).toMatchObject({ role: "textbox", name: "Name" });
    await driver.input("a", { type: "key", action: "down", key: "Backspace", code: "Backspace", modifiers: 0 });
    await driver.input("a", { type: "key", action: "up", key: "Backspace", code: "Backspace", modifiers: 0 });
    expect(await title("a")).toBe("typed:a 你");

    events.length = 0;
    await driver.input("a", { type: "mouse", action: "down", x: 100, y: 275, button: "left", clickCount: 1 });
    await driver.input("a", { type: "mouse", action: "up", x: 100, y: 275, button: "left", clickCount: 1 });
    expect(events.find((e) => e.type === "select")).toMatchObject({
      type: "select",
      multiple: false,
      options: [
        expect.objectContaining({ label: "Red", value: "r" }),
        expect.objectContaining({ label: "Green", value: "g" }),
      ],
    });
    await driver.setSelectValues("a", ["g"]);
    expect(await title("a")).toBe("picked:g");
  });

  it("streams live frames and scopes focus emulation off and on around actions", async () => {
    const frames: Uint8Array[] = [];
    const stop = await driver.startScreencast("a", (f) => frames.push(f));
    await until(() => frames.length > 0);
    expect(Buffer.from(frames[0]!).subarray(0, 2).toString("hex")).toBe("ffd8");
    await stop();
    const vp = await driver.viewport("a");
    expect(vp.width).toBeGreaterThan(800);
    expect(vp.height).toBeGreaterThan(500);
  });

  it("guards main-frame navigations while letting embedded iframes run; reports why actions fail", async () => {
    events.length = 0;
    driver.setNavigationGuard("a", (url) => url.hostname !== "blocked.test");
    try {
      await expect(driver.goto("a", "http://blocked.test/")).rejects.toThrow(/blocked/);
      expect(events).toContainEqual({ type: "blocked", key: "a", host: "blocked.test" });
    } finally {
      driver.setNavigationGuard("a", null);
    }
    await driver.goto("a", `data:text/html;charset=utf-8,${encodeURIComponent(ACTION_FAILURES)}`);
    const snap = await snapshot("a");
    await expect(driver.click("a", ref(snap, "button", "Submit"))).rejects.toMatchObject({
      failure: { reason: "covered", coveringElement: '<div#notice.cookie-banner.visible "We use cookies">' },
    });
    await driver.click("a", ref(snap, "button", "Hide button"));
    await expect(driver.click("a", ref(snap, "button", "Hide me"))).rejects.toMatchObject({
      failure: { reason: "hidden" },
    });
    await expect(driver.click("a", ref(snap, "button", "Disabled"))).rejects.toMatchObject({
      failure: { reason: "disabled" },
    });
    const size = ref(snap, "combobox", "Size");
    await expect(driver.select("a", size, ["Tall"])).rejects.toMatchObject({
      failure: { reason: "options-not-found", labels: ["Small", "Medium", "Large"] },
    });
  });

  it("keeps ADR 0023 ref generations across main and iframe navigations and pushState", async () => {
    await driver.goto("a", `${fixtures.origin}/refs`);
    const snap = await snapshot("a");
    const first = ref(snap, "button", "Main action [ref=e99]");
    const child = ref(snap, "button", "Old frame action");
    expect(first).toMatch(/^p\d+e\d+$/);
    expect(child).toMatch(/^p\d+f\d+e\d+$/);
    await driver.click("a", ref(snap, "button", "Push state"));
    expect((await driver.pageInfo("a")).url).toBe(`${fixtures.origin}/refs?next`);
    expect(ref(await snapshot("a"), "button", "Main action [ref=e99]")).toBe(first);

    const beforeIframe = await snapshot("a");
    const oldChild = ref(beforeIframe, "button", "Old frame action");
    const main = ref(beforeIframe, "button", "Main action [ref=e99]");
    const sibling = ref(beforeIframe, "button", "Stable frame action");
    await driver.click("a", ref(beforeIframe, "button", "Change iframe"));
    await until(async () => (await title("a")) === "Child two");
    await driver.click("a", main);
    expect(await title("a")).toBe("main clicked");
    const afterIframe = await snapshot("a");
    expect(ref(afterIframe, "button", "Stable frame action")).toBe(sibling);
    const next = ref(afterIframe, "button", "New frame action");
    expect(next.replace(/^p\d+/, "")).toBe(oldChild.replace(/^p\d+/, ""));
    expect(next).not.toBe(oldChild);
    await expect(driver.click("a", oldChild)).rejects.toMatchObject({ failure: { reason: "earlier-page" } });
    await driver.click("a", next);
    expect(await title("a")).toBe("child clicked");

    await driver.goto("a", `${fixtures.origin}/refs/next`);
    await snapshot("a");
    await expect(driver.click("a", main)).rejects.toMatchObject({ failure: { reason: "earlier-page" } });
    expect(await driver.back("a")).toBe(true);
    const returned = await snapshot("a");
    expect(returned).toContain('button "Fresh document marker"');
    expect(ref(returned, "button", "Main action [ref=e99]")).not.toBe(main);
  });

  it("settles documents on DOM quiet and delayed navigation, waits for text/url/ref, scrolls, hovers and checks", async () => {
    if (!driver.hasWindow("a")) await driver.openWindow("a");
    await driver.goto("a", `${fixtures.origin}/hydrate`);
    expect(await snapshot("a")).toContain("Hydrated result");
    expect(await title("a")).toBe("Hydrated");

    await driver.goto("a", `${fixtures.origin}/settle`);
    let snap = await snapshot("a");
    await driver.click("a", ref(snap, "link", "Delayed link"));
    expect(await snapshot("a")).toContain('heading "Settled result"');
    await driver.goto("a", `${fixtures.origin}/settle`);
    snap = await snapshot("a");
    const search = ref(snap, "textbox", "Search");
    await driver.click("a", search);
    await driver.type("a", search, "Rei", true);
    expect(await snapshot("a")).toContain('heading "Settled result"');

    await driver.goto("a", `${fixtures.origin}/waiting`);
    snap = await snapshot("a");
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
    expect(await driver.wait("a", { target: "text", value: "Not in the fixture", gone: false }, 100)).toBe(false);
    await driver.goto("a", `${fixtures.origin}/waiting`);
    await driver.click("a", ref(await snapshot("a"), "button", "Go later"));
    expect(await driver.wait("a", { target: "url", value: "**/settled?step=*", gone: false }, 3_000)).toBe(true);

    await driver.goto("a", `${fixtures.origin}/feed`);
    expect(await snapshot("a")).not.toContain("More rows loaded");
    await driver.scroll("a", { direction: "down", pages: 1 });
    expect(await snapshot("a")).toContain("More rows loaded");
    await driver.scroll("a", { direction: "up", pages: 2 });
    await until(async () => (await title("a")) === "Top of feed");
    await driver.scroll("a", { ref: ref(await snapshot("a"), "button", "Last row") });
    expect(await title("a")).toBe("Scrolled feed");

    await driver.goto("a", `${fixtures.origin}/controls`);
    const before = await snapshot("a");
    expect(before).not.toContain("menu item");
    await driver.hover("a", ref(before, "button", "CSS trigger"));
    expect(await snapshot("a")).toContain('button "CSS menu item"');
    const css = await snapshot("a");
    await driver.hover("a", ref(css, "button", "JS trigger"));
    expect(await snapshot("a")).toContain('button "JS menu item"');
    const controls = await snapshot("a");
    const box = ref(controls, "checkbox", "Remember me");
    expect(await driver.check("a", box, true)).toBe(false);
    expect(await driver.check("a", box, true)).toBe(true);
    await expect(driver.check("a", ref(controls, "radio", "Red"), false)).rejects.toMatchObject({
      failure: { reason: "radio-uncheck" },
    });
    expect(await driver.check("a", ref(controls, "radio", "Blue"), true)).toBe(false);
    expect(await driver.check("a", ref(controls, "switch", "Notifications"), true)).toBe(false);
    expect(await snapshot("a")).toMatch(/switch "Notifications"[^\n]*\[checked\]/);
  });

  it("clicks in a frame of another site past its border and padding", async () => {
    await driver.goto("a", `${fixtures.origin}/thick-frame`);
    await expect.poll(() => snapshot("a"), { timeout: 5_000 }).toContain('button "Inner"');
    await driver.click("a", ref(await snapshot("a"), "button", "Inner"));
    await expect.poll(async () => (await driver.pageInfo("a")).title, { timeout: 5_000 }).toBe("inner clicked");
  });

  it("waits for a switch that changes late, and asks for a new look when the control was drawn anew", async () => {
    await driver.goto("a", `${fixtures.origin}/stubborn`);
    expect(await driver.check("a", ref(await snapshot("a"), "switch", "Slow switch"), true)).toBe(false);
    expect(await snapshot("a")).toMatch(/switch "Slow switch"[^\n]*\[checked\]/);
    await driver.goto("a", `${fixtures.origin}/redrawn`);
    await expect(driver.check("a", ref(await snapshot("a"), "switch", "Alerts"), true)).rejects.toMatchObject({
      failure: { reason: "stale" },
    });
    expect(await driver.check("a", ref(await snapshot("a"), "switch", "Alerts"), true)).toBe(true);
  });

  it("types slowly with input/key events and refuses secrets in custom fields", async () => {
    await driver.goto("a", `${fixtures.origin}/typing`);
    const autocomplete = ref(await snapshot("a"), "textbox", "Autocomplete");
    await driver.type("a", autocomplete, "Abé中", false, { refusalForField: fieldRefusal });
    expect(JSON.parse(await title("a"))).toEqual({
      inputs: ["", "A", "Ab", "Abé", "Abé中"],
      keys: ["Delete", "A", "b"],
    });
    await driver.goto("a", `${fixtures.origin}/typing`);
    const snap = await snapshot("a");
    const custom = ref(snap, "button", "Custom keyboard widget");
    await expect(driver.type("a", custom, "A", false)).rejects.toMatchObject({
      failure: { reason: "not-fillable" },
    });
    await driver.type("a", custom, "Ab", false, { refusalForField: fieldRefusal });
    expect(await title("a")).toBe("TypingAb");
    await expect(
      driver.type("a", ref(snap, "button", "Focus password"), "Ab", false, { refusalForField: fieldRefusal }),
    ).rejects.toMatchObject({ failure: { reason: "field-refused" } });
    expect(await title("a")).toBe("TypingAb");
  });

  it("uses human-paced pointer movement and typing when enabled", async () => {
    humanInput = true;
    try {
      await driver.goto("a", `${fixtures.origin}/typing`);
      const snap = await snapshot("a");
      const field = ref(snap, "textbox", "Autocomplete");
      await driver.click("a", field);
      await driver.type("a", field, "hello, world!", false);
      expect(await title("a")).toContain('"hello, world!"');
    } finally {
      humanInput = false;
    }
  });

  it("wakes document settle on net.quiet before the 1s cap", async () => {
    const key = "dev-net-quiet";
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const off = source.onEvent((tabId, method, params) => {
      const frame = (params as { frame?: { parentId?: string; url?: string } } | undefined)?.frame;
      if (method !== "Page.frameNavigated" || !frame || frame.parentId || !frame.url?.includes("/hydrate")) return;
      const timer = setTimeout(() => {
        timers.delete(timer);
        source.emit(tabId, "net.quiet", {});
      }, 50);
      timers.add(timer);
    });
    await driver.openWindow(key);
    try {
      const start = Date.now();
      await driver.goto(key, `${fixtures.origin}/hydrate`);
      expect(await snapshot(key)).toContain("Hydrated result");
      expect(Date.now() - start).toBeLessThan(900);
    } finally {
      for (const timer of timers) clearTimeout(timer);
      off();
      await driver.closeWindow(key).catch(() => undefined);
    }
  });

  it("intercepts Path B and Path C downloads, save pickers, streams and HTTP errors", async () => {
    const key = "dl";
    await driver.openWindow(key);
    try {
      await driver.goto(key, `${fixtures.origin}/path-b`);
      const clickNamed = async (name: string) => {
        const mark = events.length;
        await driver.click(key, ref(await snapshot(key), "link", name));
        return { mark, done: await downloadFor(key, mark) };
      };
      let { done } = await clickNamed("Download report");
      expect(done).toMatchObject({ download: { name: "report.txt", state: "complete", path: "" } });
      expect(bytesOf(done)).toBe("downloaded bytes");
      ({ done } = await clickNamed("Download blob"));
      expect(bytesOf(done)).toBe("blob bytes");
      ({ done } = await clickNamed("Download data"));
      expect(bytesOf(done)).toBe("hello data");
      const bigMark = events.length;
      await driver.click(key, ref(await snapshot(key), "link", "Download big"));
      done = await downloadFor(key, bigMark, 15_000);
      expect(done).toMatchObject({ download: { name: "big.txt", size: 1024 * 1024 + 4096 } });
      const skipMark = events.length;
      await driver.click(key, ref(await snapshot(key), "link", "Prevented"));
      await driver.click(key, ref(await snapshot(key), "link", "Restricted"));
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(events.slice(skipMark).some((event) => event.type === "download")).toBe(false);

      await driver.goto(key, `${fixtures.origin}/save-picker`);
      let mark = events.length;
      await driver.click(key, ref(await snapshot(key), "button", "Save note"));
      done = await downloadFor(key, mark);
      expect(done).toMatchObject({ download: { name: "note.txt", state: "complete", path: "" } });
      expect(bytesOf(done)).toBe("saved via picker");
      await driver.goto(key, `${fixtures.origin}/save-picker-stream`);
      mark = events.length;
      await driver.click(key, ref(await snapshot(key), "button", "Save stream"));
      done = await downloadFor(key, mark);
      expect(bytesOf(done)).toBe("streamed via pipe");
      await driver.goto(key, `${fixtures.origin}/save-picker-writer`);
      mark = events.length;
      await driver.click(key, ref(await snapshot(key), "button", "Save writer"));
      done = await downloadFor(key, mark);
      expect(bytesOf(done)).toBe("written via writer");

      await driver.goto(key, `${fixtures.origin}/attachment`);
      mark = events.length;
      await driver.click(key, ref(await snapshot(key), "link", "Download attachment"));
      done = await downloadFor(key, mark);
      expect(bytesOf(done)).toBe("attachment bytes");
      await driver.goto(key, `${fixtures.origin}/binary`);
      mark = events.length;
      await driver.click(key, ref(await snapshot(key), "link", "Download binary"));
      done = await downloadFor(key, mark);
      expect(bytesOf(done)).toBe("binary bytes");
      await driver.goto(key, `${fixtures.origin}/iframe-download`);
      mark = events.length;
      await driver.click(key, ref(await snapshot(key), "button", "Download in frame"));
      done = await downloadFor(key, mark);
      expect(done).toMatchObject({ download: { name: "attachment.txt", state: "complete" } });
      await driver.goto(key, `${fixtures.origin}/redirect-download`);
      mark = events.length;
      await driver.click(key, ref(await snapshot(key), "link", "Download redirected"));
      done = await downloadFor(key, mark);
      expect(bytesOf(done)).toBe("attachment bytes");
      mark = events.length;
      await expect(driver.goto(key, `${fixtures.origin}/redirect-attachment`)).rejects.toThrow(/Library/);
      done = await downloadFor(key, mark);
      expect(done).toMatchObject({ download: { name: "attachment.txt", state: "complete" } });
      await driver.goto(key, `${fixtures.origin}/cors-hint`);
      mark = events.length;
      await driver.click(key, ref(await snapshot(key), "link", "Download cross-origin"));
      done = await downloadFor(key, mark);
      expect(bytesOf(done)).toBe("cors hinted text");
      await driver.goto(key, `${fixtures.origin}/cors-error-hint`);
      mark = events.length;
      await driver.click(key, ref(await snapshot(key), "link", "Download cross-origin"));
      done = await downloadFor(key, mark);
      expect(done).toMatchObject({ download: { state: "interrupted", error: "HTTP 404" } });
    } finally {
      await driver.closeWindow(key).catch(() => undefined);
    }
  });

  it("captures a page resource, reports window close, and ignores intentional closes", async () => {
    const key = "misc";
    await driver.openWindow(key);
    await driver.goto(key, `${fixtures.origin}/download`);
    const captured = await driver.captureDownload(key, `${fixtures.origin}/download-file`);
    expect(captured.name).toBe("report.txt");
    expect(new TextDecoder().decode(captured.bytes)).toBe("downloaded bytes");
    events.length = 0;
    await driver.closeWindow(key);
    expect(driver.hasWindow(key)).toBe(false);
    expect(events.some((e) => e.type === "closed")).toBe(false);
  });

  it("captures Network and JS console on demand and detaches on release without Runtime.enable", async () => {
    const key = "inspect-network";
    await driver.openWindow(key);
    try {
      const before = events.length;
      await driver.goto(key, `${fixtures.origin}/inspect`);
      await until(async () => (await title(key)) === "Inspected");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(
        events
          .slice(before)
          .some((event) => event.key === key && (event.type === "network" || event.type === "console")),
      ).toBe(false);

      const releaseNetwork = await driver.startInspection(key, "network");
      const releaseConsole = await driver.startInspection(key, "console");
      const mark = events.length;
      await driver.goto(key, `${fixtures.origin}/inspect?run=2`);
      await until(async () => (await title(key)) === "Inspected");
      await until(() =>
        events
          .slice(mark)
          .some((event) => event.type === "network" && event.key === key && event.entry.url.includes("/network-json")),
      );
      await until(() =>
        events
          .slice(mark)
          .some(
            (event) =>
              event.type === "console" && event.key === key && event.entry.text.includes("inspect console marker"),
          ),
      );
      await until(() =>
        events
          .slice(mark)
          .some(
            (event) =>
              event.type === "console" && event.key === key && event.entry.text.includes("inspect uncaught marker"),
          ),
      );
      const network = events
        .slice(mark)
        .find((event) => event.type === "network" && event.key === key && event.entry.url.includes("/network-json"));
      expect(network).toMatchObject({ entry: { method: "GET", status: 200, mimeType: "application/json" } });
      if (network?.type === "network") expect(network.entry.responseBody).toContain("fixture response");
      const warning = events
        .slice(mark)
        .find(
          (event) =>
            event.type === "console" && event.key === key && event.entry.text.includes("inspect console marker"),
        );
      expect(warning).toMatchObject({ entry: { level: "warning" } });
      const exceptions = events.filter(
        (event) =>
          event.type === "console" && event.key === key && event.entry.text.includes("inspect uncaught marker"),
      );
      expect(exceptions[0]).toMatchObject({ entry: { level: "error" } });

      await releaseNetwork();
      await releaseConsole();
      // The current page's hook is restored: its own console and fetch no longer emit events.
      const afterRelease = events.length;
      await driver.click(key, ref(await snapshot(key), "button", "Inspect request"));
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(
        events
          .slice(afterRelease)
          .some((event) => event.key === key && (event.type === "network" || event.type === "console")),
      ).toBe(false);
      // New documents no longer install the hook either.
      const afterNavigate = events.length;
      await driver.goto(key, `${fixtures.origin}/inspect?run=3`);
      await until(async () => (await title(key)) === "Inspected");
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(
        events
          .slice(afterNavigate)
          .some((event) => event.key === key && (event.type === "network" || event.type === "console")),
      ).toBe(false);
    } finally {
      await driver.closeWindow(key).catch(() => undefined);
    }
  });
});
