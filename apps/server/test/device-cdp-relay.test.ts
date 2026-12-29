import { chromium } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { mapSnapshotRefs, snapshotRef } from "../src/browser/snapshot-view.ts";
import { LENT_URL, type OpenedTab, type TabSize, type TabSource } from "../src/browser/tab-source.ts";
import { CdpBrowserDriver } from "../src/node/browser-cdp.ts";
import { DeviceCdpRelay } from "../src/node/device-cdp-relay.ts";
import { nullLogger } from "../src/util/log.ts";
import { serveBrowserFixtures } from "./fixtures/browser.ts";
import { ChromiumTabSource } from "./fixtures/chromium-tab-source.ts";

// The real-Chromium half is opt-in like browser-cdp.test.ts: set REI_BROWSER_CDP to a Chromium DevTools endpoint the
// fixture pages on 127.0.0.1 can be reached from (for example a local headless Chrome started with
// --remote-debugging-port=9222 and its own --user-data-dir). Each tab is reached through its own page connection,
// as the extension reaches a tab, so the relay never sees the real browser.
const ENDPOINT = process.env.REI_BROWSER_CDP;

/** A tab source that records what reaches it and lets a test play the tabs' events. */
class RecordingSource implements TabSource {
  readonly sent: { tabId: string; method: string; params?: object; sessionId?: string }[] = [];
  readonly resized: { tabId: string; size: TabSize }[] = [];
  readonly closed: string[] = [];
  readonly #events = new Set<(tabId: string, method: string, params: unknown, sessionId?: string) => void>();
  readonly #closes = new Set<(tabId: string, reason: string) => void>();
  readonly #opens = new Set<(tab: OpenedTab, openerTabId: string) => void>();
  #next = 0;

  async open(url: string): Promise<OpenedTab> {
    return { tabId: `tab-${++this.#next}`, url, title: "" };
  }
  async close(tabId: string): Promise<void> {
    this.closed.push(tabId);
  }
  async resize(tabId: string, size: TabSize): Promise<void> {
    this.resized.push({ tabId, size });
  }
  async send(tabId: string, method: string, params?: object, sessionId?: string): Promise<unknown> {
    this.sent.push({ tabId, method, params, ...(sessionId ? { sessionId } : {}) });
    if (method === "Runtime.evaluate") return { result: { type: "number", value: 2 } };
    if (method === "Target.getTargetInfo") return { targetInfo: { targetId: `TARGET-${tabId}`, type: "page" } };
    return {};
  }
  onEvent(listener: (tabId: string, method: string, params: unknown, sessionId?: string) => void): () => void {
    this.#events.add(listener);
    return () => this.#events.delete(listener);
  }
  onClosed(listener: (tabId: string, reason: string) => void): () => void {
    this.#closes.add(listener);
    return () => this.#closes.delete(listener);
  }
  onOpened(listener: (tab: OpenedTab, openerTabId: string) => void): () => void {
    this.#opens.add(listener);
    return () => this.#opens.delete(listener);
  }
  /** A page in `openerTabId` opened a tab. */
  popup(openerTabId: string, url: string): void {
    const tab = { tabId: `tab-${++this.#next}`, url, title: "" };
    for (const l of this.#opens) l(tab, openerTabId);
  }
  emit(tabId: string, method: string, params: unknown = {}, sessionId?: string): void {
    for (const l of this.#events) l(tabId, method, params, sessionId);
  }
  gone(tabId: string): void {
    for (const l of this.#closes) l(tabId, "closed");
  }
  /** What reached the tabs, apart from the one Target.getTargetInfo the relay asks each new tab for its own id. */
  methods(): string[] {
    return this.sent.filter((s) => s.method !== "Target.getTargetInfo").map((s) => s.method);
  }
}

interface Message {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

/** A raw CDP client, so the test sees every frame in order. */
async function client(endpoint: string, headers?: Record<string, string>) {
  const ws = new WebSocket(endpoint, { headers });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
    ws.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
  });
  const frames: Message[] = [];
  const waiting = new Map<number, (m: Message) => void>();
  ws.on("message", (data) => {
    const m = JSON.parse(data.toString()) as Message;
    frames.push(m);
    if (m.id !== undefined) waiting.get(m.id)?.(m);
  });
  let id = 0;
  const call = (method: string, params?: object, sessionId?: string): Promise<Message> => {
    const n = ++id;
    ws.send(JSON.stringify({ id: n, method, params, sessionId }));
    return new Promise((resolve) => waiting.set(n, resolve));
  };
  const ok = async (method: string, params?: object, sessionId?: string) => {
    const m = await call(method, params, sessionId);
    if (m.error) throw new Error(`${method}: ${m.error.message}`);
    return m.result ?? {};
  };
  const events = (method: string) => frames.filter((f) => f.method === method);
  /** Waits until everything the relay has sent so far is here: it answers a ping on the same socket, after those frames. */
  const settle = () =>
    new Promise<void>((resolve) => {
      ws.once("pong", () => resolve());
      ws.ping();
    });
  return { ws, frames, call, ok, events, settle };
}

const relays: DeviceCdpRelay[] = [];
afterEach(async () => {
  for (const r of relays.splice(0)) await r.close();
});

async function relayOver(source: TabSource, log = nullLogger) {
  const relay = await DeviceCdpRelay.start({ source, log });
  relays.push(relay);
  return relay;
}

/** Connects like Playwright: version, auto-attach, then one tab. */
async function connected(source = new RecordingSource()) {
  const relay = await relayOver(source);
  const c = await client(relay.endpoint);
  await c.ok("Browser.getVersion");
  await c.ok("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  const { targetId } = (await c.ok("Target.createTarget", { url: "about:blank", newWindow: true })) as {
    targetId: string;
  };
  const attached = c.events("Target.attachedToTarget").at(-1)!;
  return { relay, c, source, targetId, primary: attached.params!.sessionId as string };
}

describe("DeviceCdpRelay with a recording tab source", () => {
  it("answers browser-level methods itself and sends page traffic to the tab", async () => {
    const { c, source, targetId, primary } = await connected();
    const attached = c.frames.findIndex((f) => f.method === "Target.attachedToTarget");
    const created = c.frames.findIndex((f) => f.result?.targetId === targetId);
    // Playwright makes the page from the event, so it comes before the reply.
    expect(attached).toBeGreaterThanOrEqual(0);
    expect(attached).toBeLessThan(created);
    expect(c.frames[attached]).toMatchObject({
      params: { targetInfo: { targetId, type: "page", attached: true }, waitingForDebugger: false },
    });
    expect(c.frames[attached]!.sessionId).toBeUndefined();

    expect(await c.ok("Runtime.evaluate", { expression: "1+1" }, primary)).toEqual({
      result: { type: "number", value: 2 },
    });
    expect(targetId).toBe("TARGET-tab-1");
    expect(source.sent).toEqual([
      { tabId: "tab-1", method: "Target.getTargetInfo" },
      { tabId: "tab-1", method: "Runtime.evaluate", params: { expression: "1+1" } },
    ]);
    expect(await c.ok("Target.getTargetInfo", {}, primary)).toMatchObject({ targetInfo: { targetId } });
    expect(await c.ok("Target.getTargetInfo")).toMatchObject({ targetInfo: { type: "browser" } });
    expect(await c.ok("Target.getBrowserContexts")).toEqual({ browserContextIds: [] });
    expect(await c.ok("Browser.setDownloadBehavior", { behavior: "deny" })).toEqual({});
    const { windowId } = (await c.ok("Browser.getWindowForTarget", { targetId })) as { windowId: number };
    await c.ok("Browser.setWindowBounds", { windowId, bounds: { width: 900, height: 700 } });
    expect(source.resized).toEqual([{ tabId: "tab-1", size: { width: 900, height: 700 } }]);

    expect(await c.ok("Target.closeTarget", { targetId })).toEqual({ success: true });
    expect(source.closed).toEqual(["tab-1"]);
    expect(c.events("Target.detachedFromTarget")).toEqual([
      { method: "Target.detachedFromTarget", params: { sessionId: primary, targetId } },
    ]);
    // Only the page command reached the tab.
    expect(source.methods()).toEqual(["Runtime.evaluate"]);
  });

  it("forwards Browser.setDownloadBehavior with eventsEnabled: true to held tabs", async () => {
    const { c, source } = await connected();
    expect(await c.ok("Browser.setDownloadBehavior", { behavior: "deny" })).toEqual({});
    expect(source.sent.some((s) => s.method === "Browser.setDownloadBehavior")).toBe(false);
    expect(
      await c.ok("Browser.setDownloadBehavior", {
        behavior: "allow",
        downloadPath: "/tmp/staging",
        eventsEnabled: true,
      }),
    ).toEqual({});
    expect(source.sent.find((s) => s.method === "Browser.setDownloadBehavior")).toMatchObject({
      tabId: "tab-1",
      method: "Browser.setDownloadBehavior",
      params: { behavior: "allow", downloadPath: "/tmp/staging", eventsEnabled: true },
    });
  });

  it("gives alias sessions the events of the domains they enabled, enabling and disabling the tab once", async () => {
    const { c, source, targetId, primary } = await connected();
    const { sessionId: browser } = (await c.ok("Target.attachToBrowserTarget")) as { sessionId: string };
    expect(c.events("Target.attachedToTarget").at(-1)).toMatchObject({ params: { targetInfo: { type: "browser" } } });
    const { sessionId: alias } = (await c.ok("Target.attachToTarget", { targetId, flatten: true }, browser)) as {
      sessionId: string;
    };
    // Announced on the session it was asked on.
    expect(c.events("Target.attachedToTarget").at(-1)).toMatchObject({
      sessionId: browser,
      params: { sessionId: alias },
    });
    expect(await c.ok("Target.getTargetInfo", {}, alias)).toMatchObject({ targetInfo: { targetId } });

    await c.ok("Page.enable", {}, primary);
    await c.ok("Page.enable", {}, alias);
    await c.ok("Fetch.enable", { patterns: [{ resourceType: "Document" }] }, alias);
    await c.ok("Page.startScreencast", { format: "jpeg" }, alias);
    expect(source.methods()).toEqual(["Page.enable", "Fetch.enable", "Page.startScreencast"]);

    const before = c.frames.length;
    source.emit("tab-1", "Page.loadEventFired", { timestamp: 1 });
    source.emit("tab-1", "Fetch.requestPaused", { requestId: "r1" });
    source.emit("tab-1", "Page.screencastFrame", { sessionId: 1, data: "" });
    source.emit("tab-1", "Runtime.consoleAPICalled", { type: "log" });
    source.emit("tab-1", "net.quiet", {});
    await c.settle();
    const routed = c.frames
      .slice(before)
      .map((f) => `${f.method}@${f.sessionId === alias ? "alias" : f.sessionId === primary ? "primary" : f.sessionId}`);
    expect(routed).toEqual([
      "Page.loadEventFired@primary",
      "Page.loadEventFired@alias",
      "Fetch.requestPaused@alias",
      "Page.screencastFrame@alias",
      // No session enabled Runtime here, so the primary has it.
      "Runtime.consoleAPICalled@primary",
      "net.quiet@primary",
      "net.quiet@alias",
    ]);

    // The primary still has Page: the alias's disable does not reach the tab.
    await c.ok("Page.disable", {}, alias);
    expect(source.methods()).not.toContain("Page.disable");
    await c.ok("Target.detachFromTarget", { sessionId: alias }, browser);
    await c.settle();
    expect(c.events("Target.detachedFromTarget").at(-1)).toMatchObject({
      sessionId: browser,
      params: { sessionId: alias, targetId },
    });
    // What the alias alone held is let go on the tab.
    expect(source.methods().slice(3).sort()).toEqual(["Fetch.disable", "Page.stopScreencast"]);
    // No browser-level method reached the tab.
    expect(source.methods().filter((m) => m.startsWith("Browser.") || m.startsWith("Target."))).toEqual([]);
  });

  it("keeps a tab's child sessions under their own ids", async () => {
    const { c, source, primary } = await connected();
    await c.ok("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, primary);
    source.emit("tab-1", "Target.attachedToTarget", { sessionId: "CHILD", targetInfo: { type: "iframe" } });
    await c.settle();
    expect(c.events("Target.attachedToTarget").at(-1)).toMatchObject({
      sessionId: primary,
      params: { sessionId: "CHILD" },
    });
    await c.ok("Runtime.enable", {}, "CHILD");
    expect(source.sent.at(-1)).toEqual({ tabId: "tab-1", method: "Runtime.enable", params: {}, sessionId: "CHILD" });
    source.emit("tab-1", "Runtime.executionContextCreated", { context: { id: 1 } }, "CHILD");
    source.emit("tab-1", "Runtime.executionContextCreated", { context: { id: 2 } }, "UNKNOWN");
    await c.settle();
    expect(c.events("Runtime.executionContextCreated").map((f) => f.sessionId)).toEqual(["CHILD"]);
    source.emit("tab-1", "Target.detachedFromTarget", { sessionId: "CHILD" });
    await c.settle();
    expect((await c.call("Runtime.enable", {}, "CHILD")).error).toBeDefined();
  });

  it("announces a tab that a page opened as a target with its opener", async () => {
    const { c, source, targetId } = await connected();
    source.popup("tab-1", "https://example.test/");
    await c.settle();
    expect(c.events("Target.attachedToTarget").at(-1)).toMatchObject({
      params: { targetInfo: { targetId: "TARGET-tab-2", openerId: targetId, url: "https://example.test/" } },
    });
    expect(await c.ok("Target.getTargets")).toMatchObject({
      targetInfos: [{ targetId }, { targetId: "TARGET-tab-2", openerId: targetId }],
    });
  });

  it("detaches every session of a tab its owner closed", async () => {
    const { c, source, targetId, primary } = await connected();
    const { sessionId: browser } = (await c.ok("Target.attachToBrowserTarget")) as { sessionId: string };
    const { sessionId: alias } = (await c.ok("Target.attachToTarget", { targetId, flatten: true }, browser)) as {
      sessionId: string;
    };
    source.gone("tab-1");
    await c.settle();
    expect(c.events("Target.detachedFromTarget")).toEqual([
      { method: "Target.detachedFromTarget", sessionId: browser, params: { sessionId: alias, targetId } },
      { method: "Target.detachedFromTarget", params: { sessionId: primary, targetId } },
    ]);
    expect((await c.call("Runtime.evaluate", {}, primary)).error).toBeDefined();
    expect((await c.call("Target.closeTarget", { targetId })).error).toBeDefined();
  });

  it("refuses unsupported browser-level methods and logs only their names", async () => {
    const lines: string[] = [];
    const log = {
      ...nullLogger,
      warn: (event: string, fields?: object) => void lines.push(`${event} ${JSON.stringify(fields)}`),
    };
    const source = new RecordingSource();
    const relay = await relayOver(source, log);
    const c = await client(relay.endpoint);
    await c.ok("Target.setAutoAttach", { autoAttach: true, flatten: true });
    await c.ok("Target.createTarget", { url: "about:blank" });
    const primary = c.events("Target.attachedToTarget")[0]!.params!.sessionId as string;
    expect((await c.call("Browser.close")).error).toMatchObject({ code: -32601 });
    expect((await c.call("Storage.setCookies", { cookies: [{ name: "secret", value: "x" }] })).error).toMatchObject({
      code: -32601,
    });
    expect((await c.call("Browser.grantPermissions", { permissions: ["geolocation"] }, primary)).error).toBeDefined();
    expect((await c.call("Target.createTarget", { url: "about:blank" }, primary)).error).toBeDefined();
    // A source without lent tabs cannot give one.
    expect((await c.call("Target.createTarget", { url: LENT_URL })).error).toMatchObject({
      message: "This browser has no lent tabs",
    });
    expect(lines).toEqual([
      'device.relay_unsupported {"method":"Browser.close"}',
      'device.relay_unsupported {"method":"Storage.setCookies"}',
      'device.relay_unsupported {"method":"Browser.grantPermissions"}',
      'device.relay_unsupported {"method":"Target.createTarget"}',
    ]);
    expect(source.methods()).toEqual([]);
  });

  it("serves one loopback client on its own path, without an Origin", async () => {
    const source = new RecordingSource();
    const relay = await relayOver(source);
    const url = new URL(relay.endpoint);
    expect(url.hostname).toBe("127.0.0.1");
    expect(url.pathname).toMatch(/^\/devtools\/browser\/[\w-]{32}$/);
    await expect(client(`ws://127.0.0.1:${url.port}/devtools/browser/guess`)).rejects.toThrow("HTTP 404");
    await expect(client(relay.endpoint, { origin: "http://127.0.0.1:5173" })).rejects.toThrow("HTTP 403");
    const first = await client(relay.endpoint);
    await expect(client(relay.endpoint)).rejects.toThrow("HTTP 409");
    expect(await first.ok("Browser.getVersion")).toMatchObject({ protocolVersion: "1.3" });
    await first.ok("Target.setAutoAttach", { autoAttach: true, flatten: true });
    await first.ok("Target.createTarget", { url: "about:blank" });
    // The relay is single use: once its client leaves, it closes, and closes its tabs.
    let closed = false;
    relay.onClose(() => {
      closed = true;
    });
    first.ws.close();
    await expect.poll(() => closed, { timeout: 5_000 }).toBe(true);
    await expect.poll(() => source.closed, { timeout: 5_000 }).toEqual(["tab-1"]);
  });
});

describe.skipIf(!ENDPOINT)("DeviceCdpRelay over a real Chromium's tabs", () => {
  let fixtures: Awaited<ReturnType<typeof serveBrowserFixtures>>;
  let source: ChromiumTabSource;
  const unsupported: string[] = [];
  const log = {
    ...nullLogger,
    warn: (event: string, fields?: object) => void unsupported.push(`${event} ${JSON.stringify(fields)}`),
  };

  beforeAll(async () => {
    fixtures = await serveBrowserFixtures();
  });
  afterAll(async () => {
    await fixtures.close();
  });
  afterEach(async () => {
    await source.dispose();
  });

  it("is a browser to connectOverCDP: a page from Target.createTarget, its own CDP session, and a clean close", async () => {
    source = new ChromiumTabSource(ENDPOINT!);
    const relay = await relayOver(source, log);
    const browser = await chromium.connectOverCDP(relay.endpoint, { timeout: 10_000 });
    const context = browser.contexts()[0]!;
    const bcdp = await browser.newBrowserCDPSession();
    const { targetId } = (await bcdp.send("Target.createTarget", { url: "about:blank", newWindow: true })) as {
      targetId: string;
    };
    await expect.poll(() => context.pages().length).toBe(1);
    const page = context.pages()[0]!;
    const cdp = await context.newCDPSession(page);
    expect(((await cdp.send("Target.getTargetInfo")) as { targetInfo: { targetId: string } }).targetInfo.targetId).toBe(
      targetId,
    );
    await page.goto(`data:text/html,<title>t</title><button onclick="document.title='hit'">Go</button>`);
    await page.getByRole("button", { name: "Go" }).click();
    expect(await page.title()).toBe("hit");
    await cdp.detach();
    await bcdp.send("Target.closeTarget", { targetId });
    await expect.poll(() => page.isClosed()).toBe(true);
    await browser.close();
    expect(unsupported).toEqual([]);
  });

  it("installs the save-picker hook into a tab that was already loaded before it was lent", async () => {
    source = new ChromiumTabSource(ENDPOINT!);
    const tab = await source.open(`${fixtures.origin}/save-picker`, { width: 1280, height: 800 });
    await expect
      .poll(async () => {
        const result = (await source.send(tab.tabId, "Runtime.evaluate", {
          expression: "document.readyState",
          returnByValue: true,
        })) as { result: { value?: string } };
        return result.result.value;
      })
      .toBe("complete");
    source.lend(tab);
    const relay = await relayOver(source, log);
    const driver = new CdpBrowserDriver({ endpoint: relay.endpoint, device: true, log });
    try {
      await driver.openWindow("w", LENT_URL);
      const raw = await driver.snapshot("w");
      const snap = mapSnapshotRefs(raw.raw, (r) => snapshotRef(raw, r));
      const save = /\[ref=(p\d+(?:f\d+)?e\d+)\]/.exec(
        snap.split("\n").find((l) => l.includes('button "Save note"')) ?? "",
      )![1]!;
      await driver.click("w", save);
      await expect.poll(async () => (await driver.pageInfo("w")).title).toBe("saved");
      await driver.closeWindow("w");
    } finally {
      await driver.close();
    }
    expect(unsupported).toEqual([]);
  });

  it("runs CdpBrowserDriver: a window, an ai snapshot, click and type by ref, the file picker shim and a screencast", async () => {
    source = new ChromiumTabSource(ENDPOINT!);
    const relay = await relayOver(source, log);
    const driver = new CdpBrowserDriver({ endpoint: relay.endpoint, device: true, log });
    try {
      await driver.openWindow("w");
      await driver.goto("w", `${fixtures.origin}/upload`);
      const raw = await driver.snapshot("w");
      const snap = mapSnapshotRefs(raw.raw, (r) => snapshotRef(raw, r));
      const ref = (role: string, name: string) => {
        const line = snap.split("\n").find((l) => l.trimStart().startsWith(`- ${role} "${name}"`));
        const m = /\[ref=(p\d+(?:f\d+)?e\d+)\]/.exec(line ?? "");
        if (!m) throw new Error(`no ${role} ${name} in\n${snap}`);
        return m[1]!;
      };
      const title = async () => (await driver.pageInfo("w")).title;

      const open = ref("button", "Open drawing");
      const target = await driver.uploadTarget("w", open);
      const file = { name: "drawing.json", mediaType: "application/json", bytes: new TextEncoder().encode("{}") };
      await driver.upload("w", open, target, file, () => {});
      await expect.poll(title).toBe("drawing.json|application/json|{}|native handle");

      await driver.goto(
        "w",
        `data:text/html,<title>start</title><input aria-label="Name" oninput="document.title='typed:'+this.value"><button onclick="document.title='clicked:'+event.isTrusted">Go</button>`,
      );
      const raw2 = await driver.snapshot("w");
      const snap2 = mapSnapshotRefs(raw2.raw, (r) => snapshotRef(raw2, r));
      const ref2 = (role: string, name: string) =>
        /\[ref=(p\d+(?:f\d+)?e\d+)\]/.exec(snap2.split("\n").find((l) => l.includes(`${role} "${name}"`)) ?? "")![1]!;
      await driver.click("w", ref2("button", "Go"));
      expect(await title()).toBe("clicked:true");
      await driver.type("w", ref2("textbox", "Name"), "Ada", false);
      expect(await title()).toBe("typed:Ada");

      const frames: Uint8Array[] = [];
      const stop = await driver.startScreencast("w", (f) => frames.push(f));
      await expect.poll(() => frames.length).toBeGreaterThan(0);
      await stop();
      expect(Buffer.from(frames[0]!).subarray(0, 2).toString("hex")).toBe("ffd8");

      await driver.closeWindow("w");
      expect(driver.hasWindow("w")).toBe(false);
    } finally {
      await driver.close();
    }
    expect(unsupported).toEqual([]);
  });
});
