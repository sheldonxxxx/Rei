import { describe, expect, it } from "vitest";
import { TabRelay } from "../src/relay.ts";
import type { BrowserEvent } from "../src/wire.ts";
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
    flush: () => new Promise((r) => setTimeout(r, 0)),
  };
}

describe("TabRelay", () => {
  it("opens a tab in its own window and group, attached, and sends Rei's commands to it", async () => {
    const t = setup();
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

  it("reports a finished download from Rei's tab, matched by its URL or by Rei's last action", async () => {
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
    t.chrome.onDownloadChanged.fire({ id: 1, state: { current: "in_progress" } });
    t.chrome.onDownloadChanged.fire({ id: 1, state: { current: "complete" } });
    await t.flush();
    expect(t.events.at(-1)).toEqual({
      type: "download",
      tabId,
      name: "a.pdf",
      size: 12,
      mediaType: "application/pdf",
      path: "/Users/me/Downloads/a.pdf",
    });

    // No DevTools event: Rei clicked in the tab a moment ago.
    await t.relay.call("tab.send", { tabId, method: "Input.dispatchMouseEvent", params: {} });
    t.advance(1_000);
    t.chrome.downloadsById.set(2, { id: 2, url: "blob:x", filename: "C:\\dl\\b.csv", mime: "", totalBytes: 4 });
    t.chrome.onDownloadCreated.fire(t.chrome.downloadsById.get(2)!);
    t.chrome.onDownloadChanged.fire({ id: 2, state: { current: "complete" } });
    await t.flush();
    expect(t.events.at(-1)).toMatchObject({
      type: "download",
      name: "b.csv",
      size: 4,
      mediaType: "application/octet-stream",
    });

    // Long after: the owner's own download, not reported. An interrupted one is forgotten.
    t.advance(60_000);
    t.chrome.downloadsById.set(3, { id: 3, url: "https://x.example/c", filename: "/d/c", mime: "", totalBytes: 1 });
    t.chrome.onDownloadCreated.fire(t.chrome.downloadsById.get(3)!);
    t.chrome.onDownloadChanged.fire({ id: 3, state: { current: "complete" } });
    t.chrome.onEvent.fire({ tabId: Number(tabId) }, "Page.downloadWillBegin", { url: "https://mail.example/d" });
    t.chrome.onDownloadCreated.fire({ id: 4, url: "https://mail.example/d", filename: "", mime: "", totalBytes: 1 });
    t.chrome.onDownloadChanged.fire({ id: 4, state: { current: "interrupted" } });
    t.chrome.onDownloadChanged.fire({ id: 4, state: { current: "complete" } });
    await t.flush();
    expect(t.events.filter((e) => e.type === "download")).toHaveLength(2);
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
});
