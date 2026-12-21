import type { BrowserEvent } from "@rei/device-pairing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NET_QUIET_EVENT, NetQuietTracker } from "../src/net-quiet.ts";
import { TabRelay } from "../src/relay.ts";
import { FakeChrome } from "./fake-chrome.ts";

afterEach(() => {
  vi.useRealTimers();
});

function tracker(held: number[]) {
  const chrome = new FakeChrome();
  const quiet: number[] = [];
  const heldSet = new Set(held);
  const net = new NetQuietTracker({
    webRequest: chrome.api.webRequest,
    isHeld: (tabId) => heldSet.has(tabId),
    onQuiet: (tabId) => quiet.push(tabId),
    now: () => Date.now(),
  });
  const stop = net.start();
  return { chrome, quiet, heldSet, net, stop };
}

describe("NetQuietTracker", () => {
  it("tracks only agent-held tabs for 5s after arming and emits net.quiet once dynamic requests settle", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const t = tracker([1]);
    expect(t.chrome.onBeforeRequest.filters).toEqual([{ urls: ["http://*/*", "https://*/*"] }]);
    expect(t.chrome.onCompleted.filters).toEqual([{ urls: ["http://*/*", "https://*/*"] }]);
    expect(t.chrome.onErrorOccurred.filters).toEqual([{ urls: ["http://*/*", "https://*/*"] }]);
    // A tab that is not held is never armed or reported.
    t.net.arm(2);
    t.chrome.onBeforeRequest.fire({ requestId: "owner", tabId: 2, type: "xmlhttprequest" });
    vi.advanceTimersByTime(200);
    expect(t.quiet).toEqual([]);

    t.net.arm(1);
    t.chrome.onBeforeRequest.fire({ requestId: "fetch-1", tabId: 1, type: "xmlhttprequest" });
    vi.advanceTimersByTime(500);
    expect(t.quiet).toEqual([]);
    t.chrome.onCompleted.fire({ requestId: "fetch-1", tabId: 1, type: "xmlhttprequest" });
    vi.advanceTimersByTime(100);
    expect(t.quiet).toEqual([1]);

    // Traffic after the 5s arm window is no longer tracked.
    vi.advanceTimersByTime(5_000);
    t.chrome.onBeforeRequest.fire({ requestId: "late", tabId: 1, type: "xmlhttprequest" });
    t.chrome.onCompleted.fire({ requestId: "late", tabId: 1, type: "xmlhttprequest" });
    vi.advanceTimersByTime(500);
    expect(t.quiet).toEqual([1]);
    t.stop();
    expect(t.chrome.onBeforeRequest.listeners.size).toBe(0);
  });

  it("ignores images, fonts and stylesheets", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const t = tracker([1]);
    t.net.arm(1);
    t.chrome.onBeforeRequest.fire({ requestId: "img", tabId: 1, type: "image" });
    t.chrome.onBeforeRequest.fire({ requestId: "font", tabId: 1, type: "font" });
    t.chrome.onBeforeRequest.fire({ requestId: "css", tabId: 1, type: "stylesheet" });
    vi.advanceTimersByTime(100);
    expect(t.quiet).toEqual([1]);
    // Their late completions do not trigger another quiet event.
    t.chrome.onCompleted.fire({ requestId: "img", tabId: 1, type: "image" });
    vi.advanceTimersByTime(500);
    expect(t.quiet).toEqual([1]);
    t.stop();
  });

  it("ignores requests open longer than 1s such as long-polls and streams", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const t = tracker([1]);
    t.net.arm(1);
    t.chrome.onBeforeRequest.fire({ requestId: "stream", tabId: 1, type: "xmlhttprequest" });
    vi.advanceTimersByTime(900);
    expect(t.quiet).toEqual([]);
    vi.advanceTimersByTime(200);
    expect(t.quiet).toEqual([1]);
    // Completing it later is ignored, so no second net.quiet.
    t.chrome.onCompleted.fire({ requestId: "stream", tabId: 1, type: "xmlhttprequest" });
    vi.advanceTimersByTime(500);
    expect(t.quiet).toEqual([1]);
    t.stop();
  });
});

describe("TabRelay net.quiet", () => {
  it("arms net.quiet only on agent-held tabs after main-frame commit and emits a tab event", async () => {
    vi.useFakeTimers();
    const chrome = new FakeChrome();
    const events: BrowserEvent[] = [];
    const relay = new TabRelay(chrome.api, (event) => events.push(event));
    const stop = relay.start();
    const { tabId } = (await relay.call("tab.open", { url: "https://mail.example/" })) as { tabId: string };
    const id = Number(tabId);
    const owner = chrome.ownerTab("https://bank.example/", "Bank");
    events.length = 0;

    // A subframe commit and another tab never arm it.
    chrome.onEvent.fire({ tabId: id }, "Page.frameNavigated", {
      frame: { url: "https://frame.example/", parentId: "main" },
    });
    chrome.onEvent.fire({ tabId: owner.id }, "Page.frameNavigated", { frame: { url: "https://bank.example/" } });
    vi.advanceTimersByTime(200);
    expect(events.some((e) => e.type === "tab.event" && e.method === NET_QUIET_EVENT)).toBe(false);

    chrome.onEvent.fire({ tabId: id }, "Page.frameNavigated", { frame: { url: "https://mail.example/" } });
    vi.advanceTimersByTime(100);
    expect(events.filter((e) => e.type === "tab.event" && e.method === NET_QUIET_EVENT)).toEqual([
      { type: "tab.event", tabId, method: NET_QUIET_EVENT, params: {} },
    ]);

    // Releasing the tab stops its observer.
    events.length = 0;
    await relay.call("tab.close", { tabId });
    chrome.onEvent.fire({ tabId: id }, "Page.frameNavigated", { frame: { url: "https://mail.example/" } });
    vi.advanceTimersByTime(200);
    expect(events).toEqual([]);
    stop();
  });
});
