import { describe, expect, it } from "vitest";
import { captureScrollAnchor, restoreScrollAnchor } from "./scrollAnchor.ts";

describe("scrollAnchor", () => {
  it("captures and restores by the first visible item offset", () => {
    const scroller = document.createElement("div");
    const list = document.createElement("ol");
    list.className = "msg-list";
    const first = document.createElement("li");
    first.dataset.msgId = "m1";
    const second = document.createElement("li");
    second.dataset.msgId = "m2";
    list.append(first, second);
    scroller.append(list);

    let scrollerScrollTop = 120;
    const firstBottom = -10;
    let secondTop = 18;

    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => 500 });
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => scrollerScrollTop,
      set: (value: number) => {
        scrollerScrollTop = value;
      },
    });
    scroller.getBoundingClientRect = () => new DOMRect(0, 100, 400, 300);
    first.getBoundingClientRect = () => new DOMRect(0, 100 + firstBottom - 40, 400, 40);
    second.getBoundingClientRect = () => new DOMRect(0, 100 + secondTop, 400, 60);

    const anchor = captureScrollAnchor(scroller, ".msg-list");
    expect(anchor).toEqual({ id: "m2", top: 18, fromBottom: 380 });

    // Simulate older content prepended above m2, shifting m2 down by 240px.
    secondTop = 258;
    restoreScrollAnchor(scroller, anchor!, ".msg-list");
    expect(scrollerScrollTop).toBe(360);

    // No-op when browser overflow-anchor already kept m2 within 0.5px.
    secondTop = 18.25;
    restoreScrollAnchor(scroller, anchor!, ".msg-list");
    expect(scrollerScrollTop).toBe(360);
  });

  it("falls back to distance from bottom when layout geometry is unavailable", () => {
    const scroller = document.createElement("div");
    const list = document.createElement("ol");
    list.className = "msg-list";
    scroller.append(list);

    let scrollHeight = 500;
    let scrollTop = 100;
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => scrollHeight });
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });

    const anchor = captureScrollAnchor(scroller, ".msg-list");
    expect(anchor).toEqual({ id: null, top: 0, fromBottom: 400 });

    scrollHeight = 820;
    restoreScrollAnchor(scroller, anchor!, ".msg-list");
    expect(scrollTop).toBe(420);
  });
});
