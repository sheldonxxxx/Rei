import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EventSourceLike } from "./connection.ts";
import { openStream } from "./connection.ts";

class FakeES implements EventSourceLike {
  static all: FakeES[] = [];
  static get open(): number {
    return FakeES.all.filter((es) => es.readyState !== 2).length;
  }
  readyState = 0;
  onopen: ((ev: Event) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  constructor() {
    FakeES.all.push(this);
  }
  addEventListener() {}
  close() {
    this.readyState = 2;
  }
  connect() {
    this.readyState = 1;
    this.onopen?.(new Event("open"));
  }
}

/** Another tab of Rei, as this one hears it. */
class FakeChannel {
  static all = new Set<FakeChannel>();
  static claims = 0;
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor() {
    FakeChannel.all.add(this);
  }
  postMessage() {
    FakeChannel.claims++;
  }
  close() {
    FakeChannel.all.delete(this);
  }
  static otherTabClaims() {
    for (const channel of FakeChannel.all) channel.onmessage?.(new MessageEvent("message", { data: "claim" }));
  }
}

let visibility: DocumentVisibilityState = "visible";
const show = (state: DocumentVisibilityState) => {
  visibility = state;
  document.dispatchEvent(new Event("visibilitychange"));
};

let conn: { close(): void } | undefined;
const open = () => {
  const statuses: string[] = [];
  conn = openStream({
    url: "/api/stream",
    committedTypes: ["snapshot"],
    onEvent: () => {},
    onStatus: (status) => statuses.push(status),
    createEventSource: () => new FakeES(),
    backoff: () => 1_000,
  });
  return statuses;
};

beforeEach(() => {
  FakeES.all = [];
  FakeChannel.all.clear();
  FakeChannel.claims = 0;
  visibility = "visible";
  vi.useFakeTimers();
  vi.stubGlobal("BroadcastChannel", FakeChannel);
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
});
afterEach(() => {
  conn?.close();
  conn = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps a tab you can see live, whatever other tabs do", () => {
  open();
  expect(FakeChannel.claims).toBe(1);
  FakeES.all[0]!.connect();
  FakeChannel.otherTabClaims();
  expect(FakeES.open).toBe(1);
});

it("lets go of a hidden tab's connection only when another tab needs it, and opens it again when you come back", () => {
  const statuses = open();
  FakeES.all[0]!.connect();
  show("hidden");
  expect(FakeES.open).toBe(1);

  FakeChannel.otherTabClaims();
  expect(FakeES.open).toBe(0);
  vi.advanceTimersByTime(120_000); // neither the watchdog nor a retry opens it behind your back
  expect(FakeES.all).toHaveLength(1);

  show("visible");
  expect(FakeES.open).toBe(1);
  FakeES.all[1]!.connect();
  vi.advanceTimersByTime(2_000);
  expect(statuses).toEqual(["connecting", "connected"]); // back at once: no flash of "Reconnecting"
});

it("says it is reconnecting when coming back takes long", () => {
  const statuses = open();
  FakeES.all[0]!.connect();
  show("hidden");
  FakeChannel.otherTabClaims();
  show("visible");
  vi.advanceTimersByTime(1_000);
  expect(statuses.at(-1)).toBe("reconnecting");
  FakeES.all[1]!.connect();
  expect(statuses.at(-1)).toBe("connected");
});

it("waits to open until you look at a tab opened in the background", () => {
  visibility = "hidden";
  open();
  expect(FakeES.all).toHaveLength(0);
  show("visible");
  expect(FakeES.open).toBe(1);
});

it("closes when the page is left, also when the browser keeps the page for the Back button", () => {
  open();
  FakeES.all[0]!.connect();
  window.dispatchEvent(new Event("pagehide"));
  expect(FakeES.open).toBe(0);
  window.dispatchEvent(new Event("pageshow"));
  expect(FakeES.open).toBe(1);
});

it("stops listening once closed", () => {
  open();
  conn!.close();
  expect(FakeChannel.all.size).toBe(0);
  show("hidden");
  show("visible");
  window.dispatchEvent(new Event("pageshow"));
  expect(FakeES.open).toBe(0);
});

it("works in a browser without BroadcastChannel", () => {
  vi.stubGlobal("BroadcastChannel", undefined);
  open();
  expect(FakeES.open).toBe(1);
});
