import type { BrowserEvent } from "@rei/device-pairing";
import { describe, expect, it } from "vitest";
import { DETACH_NOTIFICATION_ID } from "../src/debugging-bar-notice.ts";
import { IDLE_TAB_MS, TABS_KEY, TabRelay } from "../src/relay.ts";
import { FakeChrome } from "./fake-chrome.ts";

function setup() {
  const chrome = new FakeChrome();
  const events: BrowserEvent[] = [];
  let now = 1_000;
  const relay = new TabRelay(
    chrome.api,
    (e) => events.push(e),
    () => now,
  );
  const stop = relay.start();
  const open = async (url = "https://mail.example/") =>
    (await relay.call("tab.open", { url, width: 1280, height: 900 })) as { tabId: string };
  return {
    chrome,
    events,
    relay,
    stop,
    open,
    advance: (ms: number) => {
      now += ms;
    },
    now: () => now,
    flush: () => new Promise((r) => setTimeout(r, 0)),
  };
}

describe("TabRelay", () => {
  it("opens a tab in its own window and group in separate-window mode, attached, and sends Rei's commands to it", async () => {
    const t = setup();
    t.relay.setTabPlacement("window");
    const { tabId } = await t.open();
    const id = Number(tabId);
    expect(t.chrome.attached.has(id)).toBe(true);
    expect(t.chrome.groups.has(id)).toBe(true);
    expect(t.chrome.windowSizes.get(t.chrome.tabsById.get(id)!.windowId)).toEqual({ width: 1280, height: 900 });
    expect(t.chrome.sent[0]).toMatchObject({ method: "Page.navigate", params: { url: "https://mail.example/" } });
    expect(
      await t.relay.call("tab.send", { tabId, method: "Runtime.evaluate", params: { expression: "1+1" } }),
    ).toEqual({
      result: { value: 2 },
    });
    await t.relay.call("tab.send", { tabId, method: "Runtime.enable", sessionId: "child-1" });
    expect(t.chrome.sent.at(-1)!.target).toEqual({ tabId: id, sessionId: "child-1" });
    await t.relay.call("tab.resize", { tabId, width: 800, height: 600 });
    expect(t.chrome.windowSizes.get(t.chrome.tabsById.get(id)!.windowId)).toEqual({ width: 800, height: 600 });
    expect(t.relay.holds(id)).toBe("opened");
    await t.relay.call("tab.close", { tabId });
    expect(t.chrome.tabsById.has(id)).toBe(false);
    // Rei closed it: no closed event goes back.
    expect(t.events.filter((e) => e.type === "tab.closed")).toEqual([]);
    await expect(t.relay.call("tab.unknown", {})).rejects.toThrow("Unknown call");
  });

  it("refuses tabs Rei neither opened nor was lent, and passes on only its own tabs' events", async () => {
    const t = setup();
    const mine = await t.open();
    const owner = t.chrome.ownerTab("https://bank.example/", "Bank");
    await expect(t.relay.call("tab.send", { tabId: owner.id, method: "Runtime.evaluate" })).rejects.toThrow(
      "not one Rei opened or was lent",
    );
    await expect(t.relay.call("tab.close", { tabId: owner.id })).rejects.toThrow();
    await expect(t.relay.call("tab.send", { tabId: "nonsense", method: "Page.enable" })).rejects.toThrow();
    expect(t.chrome.attached.has(owner.id!)).toBe(false);
    t.chrome.onEvent.fire({ tabId: owner.id }, "Page.loadEventFired", {});
    t.chrome.onEvent.fire({ tabId: Number(mine.tabId) }, "Page.loadEventFired", { timestamp: 1 });
    t.chrome.onEvent.fire({ tabId: Number(mine.tabId), sessionId: "s1" }, "Runtime.consoleAPICalled");
    expect(t.events).toEqual([
      { type: "tab.event", tabId: mine.tabId, method: "Page.loadEventFired", params: { timestamp: 1 } },
      { type: "tab.event", tabId: mine.tabId, method: "Runtime.consoleAPICalled", sessionId: "s1" },
    ]);
  });

  it("keeps blocked sites from Rei: no opening, no navigating, and a tab that reaches one closes", async () => {
    const t = setup();
    t.relay.setBlocked(["bank.example", "https://Health.Example", ""]);
    await expect(t.open("https://www.bank.example/login")).rejects.toThrow("bank.example is one of the sites");
    expect(t.chrome.tabsById.size).toBe(0);
    const { tabId } = await t.open("https://mail.example/");
    await expect(
      t.relay.call("tab.send", { tabId, method: "Page.navigate", params: { url: "https://health.example/x" } }),
    ).rejects.toThrow("health.example");
    // A subframe on a blocked site is left alone; the main frame reaching one closes the tab.
    t.chrome.onEvent.fire({ tabId: Number(tabId) }, "Page.frameNavigated", {
      frame: { url: "https://bank.example/ad", parentId: "main" },
    });
    expect(t.chrome.tabsById.has(Number(tabId))).toBe(true);
    t.chrome.onEvent.fire({ tabId: Number(tabId) }, "Page.frameNavigated", { frame: { url: "https://bank.example/" } });
    await t.flush();
    expect(t.chrome.tabsById.has(Number(tabId))).toBe(false);
    expect(t.events.at(-1)).toEqual({
      type: "tab.closed",
      tabId,
      reason: "bank.example is one of the sites the owner keeps from Rei, so the tab was closed.",
    });
    // A list that arrives later closes a tab already on a blocked site.
    const other = await t.open("https://news.example/");
    t.chrome.tabsById.get(Number(other.tabId))!.url = "https://news.example/";
    t.relay.setBlocked(["news.example"]);
    await t.flush();
    await t.flush();
    expect(t.chrome.tabsById.has(Number(other.tabId))).toBe(false);
  });

  it("reports the owner ending a tab or its debugging, and adopts tabs Rei's pages open", async () => {
    const t = setup();
    const a = await t.open();
    const b = await t.open();
    t.chrome.onDetach.fire({ tabId: Number(a.tabId) }, "canceled_by_user");
    t.chrome.onRemoved.fire(Number(b.tabId));
    t.chrome.onDetach.fire({ tabId: Number(a.tabId) }, "target_closed");
    expect(t.events).toEqual([
      { type: "tab.closed", tabId: a.tabId, reason: "The owner stopped Rei's debugging of the tab." },
      { type: "tab.closed", tabId: b.tabId, reason: "The tab was closed." },
    ]);

    const c = await t.open();
    t.chrome.onCreated.fire({
      id: 500,
      windowId: 3,
      pendingUrl: "https://popup.example/",
      openerTabId: Number(c.tabId),
    });
    t.chrome.onCreated.fire({ id: 501, windowId: 3, url: "https://x.example/", openerTabId: 9999 });
    t.chrome.refuseAttach.add(502);
    t.chrome.onCreated.fire({ id: 502, windowId: 3, url: "https://y.example/", openerTabId: Number(c.tabId) });
    await t.flush();
    expect(t.events.at(-1)).toEqual({
      type: "tab.opened",
      tabId: "500",
      url: "https://popup.example/",
      title: "",
      openerTabId: c.tabId,
    });
    expect(t.relay.holds(500)).toBe("opened");
    expect(t.relay.holds(501)).toBeUndefined();
    expect(t.relay.holds(502)).toBeUndefined();
  });

  it("lends the owner's tab and gives it back without closing it", async () => {
    const t = setup();
    t.relay.setBlocked(["bank.example"]);
    const tab = t.chrome.ownerTab("https://docs.example/page", "Doc");
    await t.relay.lend(tab.id!);
    await t.relay.lend(tab.id!);
    expect(t.events).toEqual([
      { type: "tab.lent", tabId: String(tab.id), url: "https://docs.example/page", title: "Doc" },
    ]);
    expect(t.relay.holds(tab.id!)).toBe("lent");
    // Rei takes the latest lent tab once; a second lent tab waits for the next adopt.
    expect(await t.relay.call("tab.adopt", {})).toEqual({
      tabId: String(tab.id),
      url: "https://docs.example/page",
      title: "Doc",
    });
    await expect(t.relay.call("tab.adopt", {})).rejects.toThrow("No tab is lent to Rei");
    // Rei does not resize the owner's window, and closing it gives it back.
    await t.relay.call("tab.resize", { tabId: tab.id, width: 1, height: 1 });
    expect(t.chrome.windowSizes.size).toBe(0);
    await t.relay.call("tab.close", { tabId: tab.id });
    expect(t.chrome.tabsById.has(tab.id!)).toBe(true);
    expect(t.chrome.attached.has(tab.id!)).toBe(false);

    await t.relay.lend(tab.id!);
    await t.relay.takeBack(tab.id!);
    expect(t.events.at(-1)).toEqual({
      type: "tab.closed",
      tabId: String(tab.id),
      reason: "The owner took the tab back.",
    });
    expect(t.chrome.tabsById.has(tab.id!)).toBe(true);
    await t.relay.takeBack(tab.id!);

    // Dragging it out of the Rei group gives it back too.
    await t.relay.lend(tab.id!);
    t.chrome.onUpdated.fire(tab.id!, { groupId: -1 }, tab);
    await t.flush();
    expect(t.relay.holds(tab.id!)).toBeUndefined();

    await expect(t.relay.lend(t.chrome.ownerTab("https://bank.example/").id!)).rejects.toThrow("bank.example");
    await expect(t.relay.lend(t.chrome.ownerTab("chrome://settings").id!)).rejects.toThrow("Only a web page");
  });

  it("reports downloaded, started and interrupted items matched by CDP, referrer, takeover or last action", async () => {
    const t = setup();
    const { tabId } = await t.open();
    t.chrome.onEvent.fire({ tabId: Number(tabId) }, "Page.downloadWillBegin", { url: "https://mail.example/a.pdf" });
    t.chrome.downloadsById.set(1, {
      id: 1,
      url: "https://mail.example/a.pdf",
      filename: "/Users/me/Downloads/a.pdf",
      mime: "application/pdf",
      totalBytes: 10,
      fileSize: 12,
    });
    t.chrome.onDownloadCreated.fire(t.chrome.downloadsById.get(1)!);
    expect(t.chrome.sessionStore.get("reiDownload:1")).toBe(Number(tabId));
    expect(t.events.at(-1)).toEqual({
      type: "download.started",
      tabId,
      downloadId: 1,
      name: "a.pdf",
      totalBytes: 10,
    });
    t.chrome.onDownloadChanged.fire({ id: 1, state: { current: "in_progress" } });
    t.chrome.onDownloadChanged.fire({ id: 1, state: { current: "complete" } });
    await t.flush();
    expect(t.events.at(-1)).toEqual({
      type: "download",
      tabId,
      downloadId: 1,
      state: "complete",
      name: "a.pdf",
      size: 12,
      mediaType: "application/pdf",
      path: "/Users/me/Downloads/a.pdf",
    });
    expect(t.chrome.sessionStore.has("reiDownload:1")).toBe(false);

    // No DevTools event: Rei clicked in the tab a moment ago.
    await t.relay.call("tab.send", { tabId, method: "Input.dispatchMouseEvent", params: {} });
    t.advance(1_000);
    t.chrome.downloadsById.set(2, { id: 2, url: "blob:x", filename: "C:\\dl\\b.csv", mime: "", totalBytes: 4 });
    t.chrome.onDownloadCreated.fire(t.chrome.downloadsById.get(2)!);
    t.chrome.onDownloadChanged.fire({ id: 2, state: { current: "complete" } });
    await t.flush();
    expect(t.events.at(-1)).toMatchObject({
      type: "download",
      downloadId: 2,
      state: "complete",
      name: "b.csv",
      size: 4,
      mediaType: "application/octet-stream",
    });

    // Browser.downloadWillBegin by guid (URL differs on redirect), progress total, then interruption.
    t.advance(1_000);
    t.chrome.onEvent.fire({ tabId: Number(tabId) }, "Browser.downloadWillBegin", {
      guid: "g-redirect",
      url: "https://mail.example/start",
      suggestedFilename: "final.bin",
    });
    t.chrome.onEvent.fire({ tabId: Number(tabId) }, "Browser.downloadProgress", {
      guid: "g-redirect",
      totalBytes: 900,
      receivedBytes: 10,
      state: "inProgress",
    });
    t.chrome.downloadsById.set(5, {
      id: 5,
      guid: "g-redirect",
      url: "https://cdn.example/other",
      filename: "",
      mime: "application/bin",
      totalBytes: 0,
    });
    t.chrome.onDownloadCreated.fire(t.chrome.downloadsById.get(5)!);
    expect(t.events.at(-1)).toEqual({
      type: "download.started",
      tabId,
      downloadId: 5,
      name: "final.bin",
      totalBytes: 900,
    });
    const item5 = t.chrome.downloadsById.get(5)!;
    item5.filename = "/tmp/rei-downloads/final.bin";
    item5.totalBytes = 900;
    t.chrome.onDownloadChanged.fire({
      id: 5,
      state: { current: "interrupted" },
      error: { current: "NETWORK_FAILED" },
    });
    await t.flush();
    expect(t.events.at(-1)).toEqual({
      type: "download",
      tabId,
      downloadId: 5,
      state: "interrupted",
      name: "final.bin",
      size: 900,
      mediaType: "application/bin",
      path: "/tmp/rei-downloads/final.bin",
      error: "NETWORK_FAILED",
    });
    // A later complete delta after interruption is ignored.
    t.chrome.onDownloadChanged.fire({ id: 5, state: { current: "complete" } });
    await t.flush();

    // Long after: the owner's own download, not reported.
    t.advance(60_000);
    t.chrome.downloadsById.set(3, { id: 3, url: "https://x.example/c", filename: "/d/c", mime: "", totalBytes: 1 });
    t.chrome.onDownloadCreated.fire(t.chrome.downloadsById.get(3)!);
    t.chrome.onDownloadChanged.fire({ id: 3, state: { current: "complete" } });
    await t.flush();
    expect(t.events.filter((e) => e.type === "download" && e.downloadId === 3)).toEqual([]);
  });

  it("attributes downloads by referrer, active takeover and the 30s action fallback, surviving session storage", async () => {
    const t = setup();
    const a = await t.open("https://mail.example/");
    const b = await t.open("https://docs.example/");
    const aId = Number(a.tabId);
    const bId = Number(b.tabId);
    t.advance(60_000);
    t.chrome.downloadsById.set(10, {
      id: 10,
      url: "https://cdn.example/file.txt",
      referrer: "https://mail.example/inbox",
      filename: "/tmp/rei-downloads/file.txt",
      mime: "text/plain",
      totalBytes: 5,
    });
    t.chrome.onDownloadCreated.fire(t.chrome.downloadsById.get(10)!);
    expect(t.events.at(-1)).toMatchObject({ type: "download.started", tabId: a.tabId, downloadId: 10 });

    // A restarted worker finds the mapping in chrome.storage.session.
    t.stop();
    t.chrome.tabsById.get(aId)!.url = "https://mail.example/";
    t.chrome.tabsById.get(bId)!.url = "https://docs.example/";
    let clock = 61_000;
    const events: BrowserEvent[] = [];
    const relay = new TabRelay(
      t.chrome.api,
      (e) => events.push(e),
      () => clock,
    );
    const stop = relay.start();
    // Even before the worker has re-learned any held tabs, the stored Rei attribution still reports the download.
    t.chrome.downloadsById.get(10)!.fileSize = 5;
    t.chrome.onDownloadChanged.fire({ id: 10, state: { current: "complete" } });
    await t.flush();
    expect(events.at(-1)).toMatchObject({
      type: "download",
      tabId: a.tabId,
      downloadId: 10,
      state: "complete",
      name: "file.txt",
      size: 5,
    });
    await relay.lend(aId);
    await relay.lend(bId);

    // Active takeover wins with no recent action or referrer.
    clock += 60_000;
    await relay.call("tab.takeover", { tabId: a.tabId, active: true });
    clock += 60_000;
    t.chrome.downloadsById.set(11, {
      id: 11,
      url: "https://x.example/z",
      filename: "/tmp/z.mp3",
      mime: "",
      totalBytes: 2,
    });
    t.chrome.onDownloadCreated.fire(t.chrome.downloadsById.get(11)!);
    expect(events.at(-1)).toMatchObject({ type: "download.started", tabId: a.tabId, downloadId: 11 });
    t.chrome.onDownloadChanged.fire({ id: 11, state: { current: "complete" } });
    await t.flush();

    // Taking over has ended; a recent action within 30s attributes the fallback.
    await relay.call("tab.takeover", { tabId: a.tabId, active: false });
    clock += 1_000;
    await relay.call("tab.send", { tabId: b.tabId, method: "Input.dispatchMouseEvent", params: {} });
    clock += 29_000;
    t.chrome.downloadsById.set(12, {
      id: 12,
      url: "https://x.example/q",
      filename: "/tmp/q.txt",
      mime: "",
      totalBytes: 1,
    });
    t.chrome.onDownloadCreated.fire(t.chrome.downloadsById.get(12)!);
    expect(events.at(-1)).toMatchObject({ type: "download.started", tabId: b.tabId, downloadId: 12 });
    t.chrome.onDownloadChanged.fire({ id: 12, state: { current: "complete" } });
    await t.flush();
    clock += 31_000;
    t.chrome.downloadsById.set(13, {
      id: 13,
      url: "https://x.example/w",
      filename: "/tmp/w.txt",
      mime: "",
      totalBytes: 1,
    });
    t.chrome.onDownloadCreated.fire(t.chrome.downloadsById.get(13)!);
    expect(events.some((e) => e.type === "download.started" && e.downloadId === 13)).toBe(false);
    stop();
  });

  it("does not rely on chrome.debugger download behavior, but still pins server overrides defensively", async () => {
    const t = setup();
    t.relay.setDownloadDir("/tmp/rei-downloads");
    const { tabId } = await t.open();
    const id = Number(tabId);
    const downloadBehavior = (s: { method: string }) =>
      s.method === "Browser.setDownloadBehavior" || s.method === "Page.setDownloadBehavior";
    // chrome.debugger rejects setDownloadBehavior in real Chrome ("Not allowed"); the extension does not send it.
    expect(t.chrome.sent.some(downloadBehavior)).toBe(false);
    const owner = t.chrome.ownerTab("https://docs.example/");
    await t.relay.lend(owner.id!);
    expect(t.chrome.sent.some(downloadBehavior)).toBe(false);

    // Defense in depth: if a server call still asks for one, its path is pinned to the vetted staging folder.
    await t.relay.call("tab.send", {
      tabId,
      method: "Browser.setDownloadBehavior",
      params: { behavior: "allow", downloadPath: "/private/elsewhere", eventsEnabled: false },
    });
    expect(t.chrome.sent.at(-1)!.params).toEqual({
      behavior: "allow",
      downloadPath: "/tmp/rei-downloads",
      eventsEnabled: true,
    });
    await t.relay.call("tab.send", {
      tabId,
      method: "Page.setDownloadBehavior",
      params: { behavior: "allow", downloadPath: "/private/elsewhere" },
    });
    expect(t.chrome.sent.at(-1)!.params).toEqual({
      behavior: "allow",
      downloadPath: "/tmp/rei-downloads",
    });

    // Recovery restores domains without attempting futile download behavior commands.
    t.chrome.sent.length = 0;
    t.chrome.detachDebugger(id, "replaced_with_devtools");
    await t.flush();
    expect(t.chrome.attached.has(id)).toBe(true);
    expect(t.chrome.sent.some(downloadBehavior)).toBe(false);

    const u = setup();
    const opened = await u.open();
    await expect(
      u.relay.call("tab.send", {
        tabId: opened.tabId,
        method: "Browser.setDownloadBehavior",
        params: { behavior: "allow", downloadPath: "/x" },
      }),
    ).rejects.toThrow("No staging download directory");
    t.stop();
    u.stop();
  });

  it("closes the tabs it opened and lets go of lent ones when the link to Rei goes", async () => {
    const t = setup();
    const opened = await t.open();
    const owner = t.chrome.ownerTab("https://docs.example/");
    await t.relay.lend(owner.id!);
    const before = t.events.length;
    await t.relay.releaseAll();
    expect(t.chrome.tabsById.has(Number(opened.tabId))).toBe(false);
    expect(t.chrome.tabsById.has(owner.id!)).toBe(true);
    expect(t.chrome.attached.size).toBe(0);
    expect(t.events).toHaveLength(before);
    t.stop();
    expect(t.chrome.onEvent.listeners.size).toBe(0);
  });

  it("closes the window again when the debugger cannot attach", async () => {
    const t = setup();
    t.chrome.refuseAttach.add(100);
    await expect(t.open()).rejects.toThrow("Another debugger");
    expect(t.chrome.tabsById.size).toBe(0);
  });

  it("refuses destructive browser methods and restricted URLs before Chrome sees them", async () => {
    const t = setup();
    const { tabId } = await t.open();
    const id = Number(tabId);
    const blocked = [
      "Network.clearBrowserCookies",
      "Network.clearBrowserCache",
      "Storage.clearCookies",
      "Storage.deleteCookies",
      "Storage.clearDataForOrigin",
      "Storage.clearDataForStorageKey",
      "Storage.getTrustTokens",
      "Browser.close",
      "Browser.grantPermissions",
      "Browser.setPermission",
      "Browser.resetPermissions",
      "ServiceWorker.stopAllWorkers",
      // Reading the profile's cookies: Rei never needs them, and a stand-in for Rei Link must not get them.
      "Network.getCookies",
      "Network.getAllCookies",
      "Storage.getCookies",
    ];
    for (const method of blocked) {
      await expect(t.relay.call("tab.send", { tabId, method, params: {} })).rejects.toThrow(method);
      expect(t.chrome.sent.some((s) => s.method === method)).toBe(false);
    }

    const schemes = [
      "file:///etc/passwd",
      "chrome://settings",
      "chrome-extension://abcdef/page.html",
      "chrome-untrusted://x/",
      "devtools://devtools/bundled/inspector.html",
      "view-source:https://mail.example/",
      "javascript:alert(1)",
      "data:text/html,hi",
    ];
    const tabsBefore = t.chrome.tabsById.size;
    for (const url of schemes) {
      const scheme = `${url.slice(0, url.indexOf(":") + 1).toLowerCase()}`;
      await expect(t.relay.call("tab.send", { tabId, method: "Page.navigate", params: { url } })).rejects.toThrow(
        scheme,
      );
      await expect(t.relay.call("tab.send", { tabId, method: "Target.createTarget", params: { url } })).rejects.toThrow(
        scheme,
      );
      await expect(t.relay.call("tab.open", { url })).rejects.toThrow(scheme);
    }
    await expect(
      t.relay.call("tab.send", { tabId, method: "Page.navigate", params: { url: "FILE:///etc/passwd" } }),
    ).rejects.toThrow("file:");
    await expect(
      t.relay.call("tab.send", { tabId, method: "Page.navigate", params: { url: "  javascript:alert(1)" } }),
    ).rejects.toThrow("javascript:");
    await expect(
      t.relay.call("tab.send", { tabId, method: "Page.navigate", params: { url: "java\tscript:alert(1)" } }),
    ).rejects.toThrow("javascript:");
    expect(t.chrome.tabsById.size).toBe(tabsBefore);
    expect(
      t.chrome.sent.some((s) => schemes.some((url) => (s.params as { url?: string } | undefined)?.url === url)),
    ).toBe(false);

    t.relay.setBlocked(["bank.example"]);
    await expect(
      t.relay.call("tab.send", { tabId, method: "Target.createTarget", params: { url: "https://bank.example/x" } }),
    ).rejects.toThrow("bank.example");
    t.relay.setBlocked([]);

    await t.relay.call("tab.send", {
      tabId,
      method: "Page.navigate",
      params: { url: "about:blank#settings", referrer: "https://mail.example/" },
    });
    expect(t.chrome.sent.at(-1)).toEqual({
      target: { tabId: id },
      method: "Page.navigate",
      params: { url: "about:blank", referrer: "https://mail.example/" },
    });
  });

  it("allows Page.bringToFront only during an active takeover", async () => {
    const t = setup();
    const { tabId } = await t.open();
    const id = Number(tabId);
    await expect(t.relay.call("tab.send", { tabId, method: "Page.bringToFront" })).rejects.toThrow(/takeover/);
    expect(t.chrome.sent.some((s) => s.method === "Page.bringToFront")).toBe(false);

    await t.relay.call("tab.takeover", { tabId, active: true });
    await t.relay.call("tab.send", { tabId, method: "Page.bringToFront" });
    expect(t.chrome.sent.at(-1)!.method).toBe("Page.bringToFront");

    t.relay.setTakeover(tabId, false);
    await expect(t.relay.call("tab.send", { tabId, method: "Page.bringToFront" })).rejects.toThrow(/takeover/);
    t.relay.setTakeover(id, true);
    expect(await t.relay.call("tab.send", { tabId, method: "Page.bringToFront" })).toEqual({});
    await expect(t.relay.call("tab.takeover", { tabId: 99999, active: true })).rejects.toThrow("not one Rei opened");
  });

  it("rejects inflight tab.send promises at once when the debugger detaches", async () => {
    const t = setup();
    const { tabId } = await t.open();
    const id = Number(tabId);
    t.chrome.heldCommands.add(`${id}:Page.getLayoutMetrics`);
    const pending = t.relay.call("tab.send", { tabId, method: "Page.getLayoutMetrics" });
    await t.flush();
    expect(t.chrome.pendingCommands).toHaveLength(1);
    let failure: Error | undefined;
    pending.catch((error: Error) => (failure = error));
    t.chrome.detachDebugger(id, "canceled_by_user");
    // Refused by the detach itself: one turn of the event loop is enough, however slow the machine is.
    await t.flush();
    expect(failure?.message).toMatch(/canceled_by_user/);
    expect(t.relay.holds(id)).toBeUndefined();

    const other = await t.open();
    const otherId = Number(other.tabId);
    t.chrome.heldCommands.add(`${otherId}:Runtime.evaluate`);
    const second = t.relay.call("tab.send", {
      tabId: other.tabId,
      method: "Runtime.evaluate",
      params: { expression: "1" },
    });
    await t.flush();
    t.chrome.detachDebugger(otherId, "replaced_with_devtools");
    await expect(second).rejects.toThrow("replaced_with_devtools");
    await t.flush();
    expect(t.chrome.attached.has(otherId)).toBe(true);
  });

  it("never auto-reattaches when the owner cancels debugging", async () => {
    const t = setup();
    const { tabId } = await t.open();
    const id = Number(tabId);
    const attachments = t.chrome.attachCalls.get(id);
    t.chrome.detachDebugger(id, "canceled_by_user");
    await t.flush();
    expect(t.chrome.attachCalls.get(id)).toBe(attachments);
    expect(t.chrome.attached.has(id)).toBe(false);
    expect(t.relay.holds(id)).toBeUndefined();
    expect(t.events.at(-1)).toEqual({
      type: "tab.closed",
      tabId,
      reason: "The owner stopped Rei's debugging of the tab.",
    });
  });

  it("restores active domains and replays only inflight read-only commands with their real results", async () => {
    const t = setup();
    const { tabId } = await t.open();
    const id = Number(tabId);
    await t.relay.call("tab.send", { tabId, method: "Page.enable" });
    await t.relay.call("tab.send", {
      tabId,
      method: "Fetch.enable",
      params: { patterns: [{ urlPattern: "*" }] },
    });
    await t.relay.call("tab.send", {
      tabId,
      method: "Fetch.enable",
      params: { patterns: [{ urlPattern: "https://mail.example/*" }] },
    });
    await t.relay.call("tab.send", { tabId, method: "Network.enable" });
    await t.relay.call("tab.send", { tabId, method: "Network.disable" });
    await t.relay.call("tab.send", { tabId, method: "Runtime.enable", sessionId: "s1" });
    for (let i = 0; i < 70; i++) await t.relay.call("tab.send", { tabId, method: "Page.getLayoutMetrics" });
    await t.relay.call("tab.send", { tabId, method: "Page.captureScreenshot" });
    await t.relay.call("tab.send", { tabId, method: "Input.dispatchMouseEvent", params: {} });

    t.chrome.commandResults.set(`${id}:DOM.describeNode`, { node: { nodeId: 7 } });
    t.chrome.commandResults.set(`${id}:Page.getLayoutMetrics`, { cssLayoutViewport: { clientWidth: 800 } });
    t.chrome.heldCommands.add(`${id}:DOM.describeNode`);
    t.chrome.heldCommands.add(`${id}:Page.getLayoutMetrics`);
    t.chrome.heldCommands.add(`${id}:Runtime.evaluate`);
    const read = t.relay.call("tab.send", { tabId, method: "DOM.describeNode", params: { nodeId: 7 } });
    const metrics = t.relay.call("tab.send", { tabId, method: "Page.getLayoutMetrics" });
    const mutate = t.relay.call("tab.send", {
      tabId,
      method: "Runtime.evaluate",
      params: { expression: "1" },
    });
    await t.flush();
    expect(t.chrome.pendingCommands).toHaveLength(3);
    t.chrome.sent.length = 0;
    t.chrome.detachDebugger(id, "replaced_with_devtools");
    const rejected = expect(mutate).rejects.toThrow("replaced_with_devtools");
    await t.flush();
    await expect(read).resolves.toEqual({ node: { nodeId: 7 } });
    await expect(metrics).resolves.toEqual({ cssLayoutViewport: { clientWidth: 800 } });
    await rejected;
    expect(t.chrome.attached.has(id)).toBe(true);
    expect(t.relay.holds(id)).toBe("opened");
    expect(t.events.filter((e) => e.type === "tab.closed")).toEqual([]);
    expect(t.chrome.sent.map((s) => s.method)).toEqual([
      "Page.enable",
      "Fetch.enable",
      "DOM.describeNode",
      "Page.getLayoutMetrics",
    ]);
    expect(t.chrome.sent.find((s) => s.method === "Fetch.enable")!.params).toEqual({
      patterns: [{ urlPattern: "https://mail.example/*" }],
    });
    for (const method of ["Input.dispatchMouseEvent", "Runtime.evaluate", "Page.captureScreenshot", "Page.navigate"])
      expect(t.chrome.sent.some((s) => s.method === method)).toBe(false);
  });

  it("waits for recovery for incoming sends and closes out on a repeated non-user detach", async () => {
    const t = setup();
    const { tabId } = await t.open();
    const id = Number(tabId);
    await t.relay.call("tab.send", { tabId, method: "Page.enable" });
    t.chrome.heldCommands.add(`${id}:Page.enable`);
    t.chrome.detachDebugger(id, "replaced_with_devtools");
    await t.flush();
    expect(t.chrome.pendingCommands).toHaveLength(1);

    let state = "pending";
    const waiting = t.relay.call("tab.send", {
      tabId,
      method: "Runtime.evaluate",
      params: { expression: "1" },
    });
    void waiting.then(
      () => {
        state = "done";
      },
      () => {
        state = "rejected";
      },
    );
    await t.flush();
    expect(state).toBe("pending");
    t.chrome.releaseHeld();
    await expect(waiting).resolves.toEqual({ result: { value: 2 } });
    expect(state).toBe("done");
    expect(t.relay.holds(id)).toBe("opened");

    const attachments = t.chrome.attachCalls.get(id);
    t.chrome.detachDebugger(id, "replaced_with_devtools");
    await t.flush();
    expect(t.chrome.attachCalls.get(id)).toBe(attachments);
    expect(t.chrome.attached.has(id)).toBe(false);
    expect(t.relay.holds(id)).toBeUndefined();
    expect(t.events.at(-1)).toEqual({
      type: "tab.closed",
      tabId,
      reason: "The tab's debugger detached again after recovery (replaced_with_devtools).",
    });
  });

  it("ignores late settlement from an earlier send attempt during replay", async () => {
    for (const kind of ["resolve", "reject"] as const) {
      const t = setup();
      const { tabId } = await t.open();
      const id = Number(tabId);
      const key = `${id}:Page.getLayoutMetrics`;
      t.chrome.commandResults.set(key, { fresh: true });
      t.chrome.heldCommands.add(key);
      const read = t.relay.call("tab.send", { tabId, method: "Page.getLayoutMetrics" });
      await t.flush();
      expect(t.chrome.pendingCommands).toHaveLength(1);
      t.chrome.heldCommands.add(key);
      t.chrome.detachDebugger(id, "replaced_with_devtools");
      await t.flush();
      expect(t.chrome.pendingCommands).toHaveLength(2);
      if (kind === "resolve") t.chrome.pendingCommands[0]!.resolve({ stale: true });
      else t.chrome.pendingCommands[0]!.reject(new Error("stale attempt failed"));
      await t.flush();
      let state = "pending";
      void read.then(
        () => {
          state = "done";
        },
        () => {
          state = "failed";
        },
      );
      await t.flush();
      expect(state).toBe("pending");
      t.chrome.pendingCommands[1]!.resolve({ fresh: true });
      await expect(read).resolves.toEqual({ fresh: true });
    }
  });

  it("cancels recovery and drops the tab when the debugger detaches again while recovering", async () => {
    const t = setup();
    const { tabId } = await t.open();
    const id = Number(tabId);
    await t.relay.call("tab.send", { tabId, method: "Page.enable" });
    t.chrome.heldCommands.add(`${id}:Page.enable`);
    t.chrome.detachDebugger(id, "replaced_with_devtools");
    await t.flush();
    expect(t.chrome.pendingCommands).toHaveLength(1);
    expect(t.chrome.attached.has(id)).toBe(true);
    const attachments = t.chrome.attachCalls.get(id);
    t.chrome.detachDebugger(id, "replaced_with_devtools");
    await t.flush();
    expect(t.chrome.attachCalls.get(id)).toBe(attachments);
    expect(t.chrome.attached.has(id)).toBe(false);
    expect(t.relay.holds(id)).toBeUndefined();
    expect(t.events.at(-1)).toEqual({
      type: "tab.closed",
      tabId,
      reason: "The tab's debugger detached again during recovery (replaced_with_devtools).",
    });
    t.chrome.releaseHeld();
    await t.flush();
    expect(t.relay.holds(id)).toBeUndefined();
  });

  it("normalizes about:blank fragments on tab.open and cleans up if the initial navigation fails", async () => {
    const t = setup();
    const blank = (await t.relay.call("tab.open", { url: "about:blank#settings" })) as {
      tabId: string;
      url: string;
    };
    expect(blank.url).toBe("about:blank");
    expect(t.chrome.sent.some((s) => s.method === "Page.navigate")).toBe(false);
    await t.relay.call("tab.close", { tabId: blank.tabId });

    const u = setup();
    u.chrome.heldCommands.add("100:Page.navigate");
    const opening = u.relay.call("tab.open", { url: "https://mail.example/" });
    await u.flush();
    expect(u.chrome.pendingCommands).toHaveLength(1);
    u.chrome.detachDebugger(100, "replaced_with_devtools");
    await expect(opening).rejects.toThrow("replaced_with_devtools");
    await u.flush();
    expect(u.chrome.tabsById.has(100)).toBe(false);
    expect(u.relay.holds(100)).toBeUndefined();
    expect(u.events.filter((e) => e.type === "tab.closed")).toEqual([]);
  });

  it("skips foreign extension popups and drops a tab cleanly when a chrome-extension URL breaks attach", async () => {
    const t = setup();
    const { tabId } = await t.open();
    const id = Number(tabId);
    t.chrome.onCreated.fire({
      id: 700,
      windowId: 3,
      pendingUrl: "chrome-extension://other/panel.html",
      openerTabId: id,
    });
    await t.flush();
    expect(t.relay.holds(700)).toBeUndefined();
    expect(t.chrome.attachCalls.has(700)).toBe(false);

    const tab = t.chrome.ownerTab("https://docs.example/");
    t.chrome.attachErrors.set(tab.id!, "Cannot access a chrome-extension:// URL of different extension");
    await expect(t.relay.lend(tab.id!)).rejects.toThrow("Chrome will not let Rei attach");
    expect(t.relay.holds(tab.id!)).toBeUndefined();
    expect(t.events.some((e) => e.type === "tab.lent" && e.tabId === String(tab.id))).toBe(false);

    t.chrome.attachErrors.set(id, "Cannot access a chrome-extension:// URL of different extension");
    t.chrome.detachDebugger(id, "replaced_with_devtools");
    await t.flush();
    await t.flush();
    expect(t.relay.holds(id)).toBeUndefined();
    expect(t.chrome.attached.has(id)).toBe(false);
    expect(t.events.at(-1)).toMatchObject({
      type: "tab.closed",
      tabId,
      reason: expect.stringContaining("chrome-extension:// URL"),
    });
    await expect(t.relay.call("tab.send", { tabId, method: "Runtime.evaluate" })).rejects.toThrow("not one Rei opened");
  });

  it("opens agent tabs in a collapsed, muted Rei group after pinned tabs, auto-collapses, and reveals on takeover", async () => {
    const t = setup();
    t.chrome.ownerTab("https://pinned.example/", "Pinned", { pinned: true });
    const current = t.chrome.ownerTab("https://docs.example/", "Docs");
    const a = await t.open("https://mail.example/");
    const id = Number(a.tabId);
    const tab = t.chrome.tabsById.get(id)!;
    expect(t.chrome.windowsById.size).toBe(1);
    expect(tab.windowId).toBe(1);
    expect(tab.active).toBe(false);
    expect(tab.muted).toBe(true);
    expect(current.active).toBe(true);
    expect(tab.groupId).toBeDefined();
    const groupId = tab.groupId!;
    expect(t.chrome.groupDetails.get(groupId)).toMatchObject({
      title: "Rei",
      color: "blue",
      collapsed: true,
      windowId: 1,
    });
    expect(t.chrome.groupMoves.at(-1)).toMatchObject({ groupId, windowId: 1, index: 1 });

    const b = await t.open("https://news.example/");
    expect(t.chrome.tabsById.get(Number(b.tabId))!.groupId).toBe(groupId);
    expect(t.chrome.tabsById.get(Number(b.tabId))!.muted).toBe(true);
    expect(t.chrome.windowsById.size).toBe(1);
    await t.relay.call("tab.resize", { tabId: a.tabId, width: 800, height: 600 });
    expect(t.chrome.windowSizes.size).toBe(0);

    // The owner switches to a tab outside the group: it collapses.
    await t.chrome.api.tabGroups.update(groupId, { collapsed: false });
    const elsewhere = t.chrome.ownerTab("https://calm.example/", "Calm");
    t.chrome.onActivated.fire({ tabId: elsewhere.id!, windowId: 1 });
    await t.flush();
    await t.flush();
    expect(t.chrome.groupDetails.get(groupId)!.collapsed).toBe(true);

    // Takeover expands/unmutes the group, activates the tab, shows the notification and tracks takeover state.
    await t.relay.call("tab.takeover", { tabId: a.tabId, active: true, agent: "Helper", reason: "Sign in" });
    expect(t.chrome.groupDetails.get(groupId)!.collapsed).toBe(false);
    expect(t.chrome.tabsById.get(id)!.muted).toBe(false);
    expect(t.chrome.tabsById.get(id)!.active).toBe(true);
    expect(t.relay.takeoverOf(id)).toEqual({ agent: "Helper", reason: "Sign in" });
    expect(t.chrome.notificationCalls.at(-1)).toMatchObject({
      id: `rei-takeover-${id}`,
      options: { type: "basic", title: "Helper needs you on mail.example", message: "Sign in" },
    });

    // A duplicate start (TakeoverService.start after the pending handoff) is idempotent.
    await t.relay.call("tab.takeover", { tabId: a.tabId, active: true, agent: "Helper", reason: "Sign in" });
    expect(t.chrome.notificationCalls).toHaveLength(1);
    // Navigating during takeover updates the tab url without firing another notification.
    const liveTab = t.chrome.tabsById.get(id)!;
    liveTab.url = "https://accounts.example/login";
    t.chrome.onUpdated.fire(id, { status: "complete", url: liveTab.url }, liveTab);
    await t.flush();
    expect(t.chrome.notificationCalls).toHaveLength(1);

    expect(t.relay.activeTakeovers()).toBe(1);
    expect(t.relay.continueTakeover(id)).toBe(true);
    expect(t.events.at(-1)).toEqual({ type: "tab.takeoverContinue", tabId: String(id) });
    await t.relay.call("tab.takeover", { tabId: a.tabId, active: false });
    expect(t.chrome.clearedNotifications).toContain(`rei-takeover-${id}`);
    expect(t.relay.takeoverOf(id)).toBeUndefined();
    expect(t.relay.activeTakeovers()).toBe(0);

    // User-initiated takeover (no reason) notifies without claiming an agent needs input.
    await t.relay.call("tab.takeover", { tabId: b.tabId, active: true });
    expect(t.relay.takeoverOf(Number(b.tabId))).toEqual({});
    expect(t.chrome.notificationCalls.at(-1)).toMatchObject({
      id: `rei-takeover-${b.tabId}`,
      options: {
        type: "basic",
        title: "You are in control on news.example",
        message: "Click Continue in the Rei toolbar button or in Rei when you are done.",
      },
    });
    await t.relay.call("tab.takeover", { tabId: b.tabId, active: false });
  });

  it("persists agent-opened and lent tabs across worker restarts and reaps only stale opened tabs", async () => {
    const t = setup();
    const opened = await t.open("https://mail.example/");
    const lent = t.chrome.ownerTab("https://docs.example/", "Doc");
    await t.relay.lend(lent.id!);
    const stored = t.chrome.store.get(TABS_KEY) as Record<string, unknown>[];
    expect(stored).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tabId: Number(opened.tabId), opened: true, lent: false, lastUsedAt: 1_000 }),
        expect.objectContaining({ tabId: lent.id, opened: false, lent: true, lastUsedAt: 1_000 }),
      ]),
    );

    // A worker restart creates a fresh relay over the same Chrome tabs and storage.
    t.stop();
    const restarted: BrowserEvent[] = [];
    const relay = new TabRelay(
      t.chrome.api,
      (event) => restarted.push(event),
      () => t.now(),
    );
    const stop = relay.start();
    await relay.ready();
    expect(relay.holds(Number(opened.tabId))).toBe("opened");
    expect(relay.holds(lent.id!)).toBe("lent");

    // Activity updates the persisted last-used time that survives another restart.
    t.advance(5_000);
    await relay.call("tab.send", { tabId: opened.tabId, method: "Runtime.evaluate", params: { expression: "1" } });
    await t.flush();
    const touched = (t.chrome.store.get(TABS_KEY) as Record<string, unknown>[]).find(
      (entry) => entry.tabId === Number(opened.tabId),
    );
    expect(touched?.lastUsedAt).toBe(t.now());

    t.advance(IDLE_TAB_MS + 1);
    expect(await relay.reapIdle()).toBe(1);
    expect(t.chrome.tabsById.has(Number(opened.tabId))).toBe(false);
    expect(t.chrome.tabsById.has(lent.id!)).toBe(true);
    expect(relay.holds(lent.id!)).toBe("lent");
    stop();
  });

  it("idle cleanup spares lent, pinned, takeover and dragged-out tabs and prunes missing entries", async () => {
    const t = setup();
    const opened = await t.open("https://mail.example/");
    const pinned = await t.open("https://pinned.example/");
    t.chrome.tabsById.get(Number(pinned.tabId))!.pinned = true;
    const takeover = await t.open("https://takeover.example/");
    await t.relay.call("tab.takeover", { tabId: takeover.tabId, active: true, agent: "Rei", reason: "Help" });
    const dragged = await t.open("https://dragged.example/");
    t.chrome.tabsById.get(Number(dragged.tabId))!.groupId = -1;
    const missing = await t.open("https://missing.example/");
    t.chrome.tabsById.delete(Number(missing.tabId));
    const lent = t.chrome.ownerTab("https://docs.example/", "Doc");
    await t.relay.lend(lent.id!);
    t.advance(IDLE_TAB_MS + 1);
    expect(await t.relay.reapIdle()).toBe(1);
    expect(t.chrome.tabsById.has(Number(opened.tabId))).toBe(false);
    expect(t.chrome.tabsById.has(Number(pinned.tabId))).toBe(true);
    expect(t.chrome.tabsById.has(Number(takeover.tabId))).toBe(true);
    expect(t.chrome.tabsById.has(Number(dragged.tabId))).toBe(true);
    expect(t.chrome.tabsById.has(lent.id!)).toBe(true);
    const stored = t.chrome.store.get(TABS_KEY) as Record<string, unknown>[];
    expect(stored.some((entry) => entry.tabId === Number(missing.tabId))).toBe(false);
  });

  it("releases an opened tab dragged into another group and skips restoring unattached or moved tabs", async () => {
    const t = setup();
    const a = await t.open("https://mail.example/");
    const id = Number(a.tabId);
    t.chrome.onUpdated.fire(id, { groupId: 424242 }, t.chrome.tabsById.get(id)!);
    await t.flush();
    await t.flush();
    expect(t.relay.holds(id)).toBeUndefined();
    expect(t.chrome.tabsById.has(id)).toBe(true);

    const b = await t.open("https://news.example/");
    const bad = await t.open("https://bad.example/");
    const moved = await t.open("https://moved.example/");
    const bId = Number(b.tabId);
    const badId = Number(bad.tabId);
    const movedId = Number(moved.tabId);
    const groupId = t.chrome.tabsById.get(bId)!.groupId!;
    await t.relay.call("tab.takeover", { tabId: b.tabId, active: true, agent: "Helper", reason: "Sign in" });
    t.stop();
    // One tab is now in a foreign group, one cannot be attached, and one still has a live takeover card.
    t.chrome.tabsById.get(movedId)!.groupId = -1;
    t.chrome.attachErrors.set(badId, "Cannot access a chrome-extension:// URL of different extension");
    const events: BrowserEvent[] = [];
    const relay = new TabRelay(
      t.chrome.api,
      (event) => events.push(event),
      () => t.now(),
    );
    const stop = relay.start();
    await relay.ready();
    expect(relay.holds(bId)).toBe("opened");
    expect(relay.holds(badId)).toBeUndefined();
    expect(relay.holds(movedId)).toBeUndefined();
    expect(t.chrome.attached.has(movedId)).toBe(false);
    expect(t.chrome.tabsById.get(bId)!.groupId).toBe(groupId);
    // Takeover state survives worker restart without firing a duplicate notification.
    expect(t.chrome.notificationCalls).toHaveLength(1);
    expect(relay.takeoverOf(bId)).toEqual({ agent: "Helper", reason: "Sign in" });
    stop();
  });

  it("coalesces a burst of canceled_by_user detaches into one notification explaining how to re-lend", async () => {
    const t = setup();
    const a = await t.open();
    const b = await t.open();
    t.chrome.detachDebugger(Number(a.tabId), "canceled_by_user");
    t.advance(1_000);
    t.chrome.detachDebugger(Number(b.tabId), "canceled_by_user");
    const notices = () => t.chrome.notificationCalls.filter((call) => call.id === DETACH_NOTIFICATION_ID);
    expect(notices()).toHaveLength(1);
    expect(notices()[0]!.options.message).toMatch(/Lend this tab to Rei/i);
    t.advance(5_000);
    const later = await t.open();
    t.chrome.detachDebugger(Number(later.tabId), "canceled_by_user");
    expect(notices()).toHaveLength(2);
  });

  it("blocks new tabs opened on blocked sites, redirects during attach, url updates, and restored blocked tabs", async () => {
    const t = setup();
    t.relay.setBlocked(["bank.example"]);
    const opener = await t.open("https://mail.example/");
    const openerId = Number(opener.tabId);

    // Blocked pendingUrl on creation is removed without attaching or emitting tab.opened.
    const blockedTab = t.chrome.ownerTab("https://bank.example/login");
    t.chrome.onCreated.fire({
      id: blockedTab.id!,
      windowId: blockedTab.windowId,
      pendingUrl: "https://bank.example/login",
      openerTabId: openerId,
    });
    await t.flush();
    await t.flush();
    expect(t.chrome.tabsById.has(blockedTab.id!)).toBe(false);
    expect(t.chrome.attachCalls.has(blockedTab.id!)).toBe(false);
    expect(t.events.some((e) => e.type === "tab.opened" && e.tabId === String(blockedTab.id))).toBe(false);

    // URL turns blocked while attaching: detach and remove without holding or reporting.
    const redirectTab = t.chrome.ownerTab("https://ok.example/");
    const origAttach = t.chrome.api.debugger.attach;
    t.chrome.api.debugger.attach = async (target, version) => {
      await origAttach(target, version);
      if (target.tabId === redirectTab.id) redirectTab.url = "https://www.bank.example/sso";
    };
    t.chrome.onCreated.fire({
      id: redirectTab.id!,
      windowId: redirectTab.windowId,
      url: "https://ok.example/",
      openerTabId: openerId,
    });
    await t.flush();
    await t.flush();
    t.chrome.api.debugger.attach = origAttach;
    expect(t.relay.holds(redirectTab.id!)).toBeUndefined();
    expect(t.chrome.attached.has(redirectTab.id!)).toBe(false);
    expect(t.chrome.tabsById.has(redirectTab.id!)).toBe(false);

    // onUpdated navigating a held tab to a blocked URL closes the tab.
    const other = await t.open("https://news.example/");
    const otherId = Number(other.tabId);
    t.chrome.onUpdated.fire(otherId, { url: "https://bank.example/account" }, t.chrome.tabsById.get(otherId)!);
    await t.flush();
    await t.flush();
    expect(t.chrome.tabsById.has(otherId)).toBe(false);

    // Persisted blocked tab is detached and skipped on restore.
    const restored = await t.open("https://docs.example/");
    const restoredId = Number(restored.tabId);
    t.stop();
    t.chrome.tabsById.get(restoredId)!.url = "https://bank.example/vault";
    const relay2 = new TabRelay(
      t.chrome.api,
      () => {},
      () => t.now(),
    );
    relay2.setBlocked(["bank.example"]);
    const stop2 = relay2.start();
    await relay2.ready();
    expect(relay2.holds(restoredId)).toBeUndefined();
    expect(t.chrome.attached.has(restoredId)).toBe(false);
    stop2();
  });

  it("never attributes unrelated-referrer, blocked-site, or owner-active-tab downloads to Rei", async () => {
    const t = setup();
    t.relay.setBlocked(["bank.example"]);
    const agent = await t.open("https://mail.example/");
    const owner = t.chrome.ownerTab("https://docs.example/");
    await t.relay.call("tab.takeover", { tabId: agent.tabId, active: true });

    // Non-empty referrer from an unrelated site must not fall back to takeover or recent action.
    t.chrome.downloadsById.set(20, {
      id: 20,
      url: "https://cdn.example/invoice.pdf",
      referrer: "https://personal.example/orders",
      filename: "/tmp/invoice.pdf",
      mime: "application/pdf",
      totalBytes: 50,
    });
    t.chrome.onDownloadCreated.fire(t.chrome.downloadsById.get(20)!);
    expect(t.events.some((e) => e.type === "download.started" && e.downloadId === 20)).toBe(false);

    // Blocked site download or referrer is ignored even with a matching CDP event.
    t.chrome.onEvent.fire({ tabId: Number(agent.tabId) }, "Page.downloadWillBegin", {
      url: "https://bank.example/statement.pdf",
    });
    t.chrome.downloadsById.set(21, {
      id: 21,
      url: "https://bank.example/statement.pdf",
      filename: "/tmp/statement.pdf",
      mime: "application/pdf",
      totalBytes: 60,
    });
    t.chrome.onDownloadCreated.fire(t.chrome.downloadsById.get(21)!);
    expect(t.events.some((e) => e.type === "download.started" && e.downloadId === 21)).toBe(false);

    // Owner switched to their own tab: empty-referrer downloads must not fall back to takeover or recent action.
    t.chrome.onActivated.fire({ tabId: owner.id!, windowId: owner.windowId });
    t.chrome.downloadsById.set(22, {
      id: 22,
      url: "https://cdn.example/owner.zip",
      filename: "/tmp/owner.zip",
      mime: "application/zip",
      totalBytes: 70,
    });
    t.chrome.onDownloadCreated.fire(t.chrome.downloadsById.get(22)!);
    expect(t.events.some((e) => e.type === "download.started" && e.downloadId === 22)).toBe(false);

    await t.relay.call("tab.takeover", { tabId: agent.tabId, active: false });
    await t.relay.call("tab.send", { tabId: agent.tabId, method: "Input.dispatchMouseEvent", params: {} });
    t.chrome.downloadsById.set(23, {
      id: 23,
      url: "https://cdn.example/owner2.zip",
      filename: "/tmp/owner2.zip",
      mime: "application/zip",
      totalBytes: 80,
    });
    t.chrome.onDownloadCreated.fire(t.chrome.downloadsById.get(23)!);
    expect(t.events.some((e) => e.type === "download.started" && e.downloadId === 23)).toBe(false);

    // Switching back to the agent tab restores takeover/recent attribution for empty-referrer downloads.
    t.chrome.onActivated.fire({ tabId: Number(agent.tabId), windowId: 1 });
    t.chrome.downloadsById.set(24, {
      id: 24,
      url: "https://cdn.example/agent.zip",
      filename: "/tmp/agent.zip",
      mime: "application/zip",
      totalBytes: 90,
    });
    t.chrome.onDownloadCreated.fire(t.chrome.downloadsById.get(24)!);
    expect(t.events.at(-1)).toMatchObject({ type: "download.started", tabId: agent.tabId, downloadId: 24 });
  });

  it("lets popups opened during takeover run natively without attaching or emitting tab.opened", async () => {
    const t = setup();
    const agent = await t.open("https://app.example/login");
    await t.relay.call("tab.takeover", { tabId: agent.tabId, active: true });
    t.events.length = 0;

    t.chrome.tabsById.set(99, {
      id: 99,
      windowId: 1,
      openerTabId: Number(agent.tabId),
      url: "https://accounts.example/oauth",
      title: "Sign in",
    });
    t.chrome.onCreated.fire(t.chrome.tabsById.get(99)!);
    await t.flush();
    expect(t.events.some((e) => e.type === "tab.opened" && e.tabId === "99")).toBe(false);
    expect(t.chrome.attached.has(99)).toBe(false);
  });
});
