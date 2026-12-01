import { describe, expect, it } from "vitest";
import { followVisibleViewport } from "./viewport.ts";

class FakeViewport extends EventTarget {
  height = 800;
  scale = 1;
}

function fakeWindow(height = 800) {
  const viewport = new FakeViewport();
  viewport.height = height;
  const root = document.createElement("div");
  const windowListeners = new Set<string>();
  const target = {
    visualViewport: viewport,
    document: { documentElement: root },
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      callback(0);
      return 0;
    },
    cancelAnimationFrame: () => {},
    addEventListener: (type: string) => windowListeners.add(type),
    removeEventListener: (type: string) => windowListeners.delete(type),
  } as unknown as Window;
  const appHeight = () => root.style.getPropertyValue("--app-height");
  return { target, viewport, appHeight, windowListeners };
}

describe("followVisibleViewport", () => {
  it("sizes the shell from the visible viewport, not the layout viewport", () => {
    const { target, appHeight } = fakeWindow(612);
    followVisibleViewport(target);
    expect(appHeight()).toBe("612px");
  });

  it("follows the visual viewport as Safari's bars collapse or a keyboard opens", () => {
    const { target, viewport, appHeight } = fakeWindow(800);
    followVisibleViewport(target);
    viewport.height = 524;
    viewport.dispatchEvent(new Event("resize"));
    expect(appHeight()).toBe("524px");
    viewport.height = 800;
    viewport.dispatchEvent(new Event("resize"));
    expect(appHeight()).toBe("800px");
  });

  it("keeps the app size while the page is pinch-zoomed", () => {
    const { target, viewport, appHeight } = fakeWindow(800);
    followVisibleViewport(target);
    viewport.scale = 2;
    viewport.height = 400;
    viewport.dispatchEvent(new Event("resize"));
    expect(appHeight()).toBe("800px");
    viewport.scale = 1;
    viewport.dispatchEvent(new Event("resize"));
    expect(appHeight()).toBe("400px");
  });

  it("stops following once cleaned up", () => {
    const { target, viewport, appHeight, windowListeners } = fakeWindow(800);
    const stop = followVisibleViewport(target);
    stop();
    viewport.height = 500;
    viewport.dispatchEvent(new Event("resize"));
    expect(appHeight()).toBe("800px");
    expect(windowListeners.size).toBe(0);
  });

  it("leaves the CSS fallback alone where there is no visual viewport", () => {
    const root = document.createElement("div");
    const target = { visualViewport: null, document: { documentElement: root } } as unknown as Window;
    expect(() => followVisibleViewport(target)).not.toThrow();
    expect(root.style.getPropertyValue("--app-height")).toBe("");
  });
});
