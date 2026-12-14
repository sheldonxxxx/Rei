import { afterEach, describe, expect, it } from "vitest";
import { scrollSectionIntoView } from "./sectionScroll.ts";

function rect(top: number): DOMRect {
  return {
    top,
    y: top,
    bottom: top,
    left: 0,
    right: 0,
    x: 0,
    width: 0,
    height: 0,
    toJSON: () => ({}),
  } as DOMRect;
}

/** A scrollable pane holding a heading, with the pane's top at 60 and the heading's content top at `top`. */
function pane(top: number, scrollTop = 0) {
  const scroller = document.createElement("div");
  scroller.style.overflowY = "auto";
  scroller.scrollTop = scrollTop;
  scroller.getBoundingClientRect = () => rect(60);
  const heading = document.createElement("h2");
  heading.getBoundingClientRect = () => rect(top);
  scroller.append(heading);
  document.body.append(scroller);
  return { scroller, heading };
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("scrollSectionIntoView", () => {
  it("moves only the named pane by the heading's own offset", () => {
    const { scroller, heading } = pane(460);
    scrollSectionIntoView(scroller, heading);
    expect(scroller.scrollTop).toBe(400);
  });

  it("grows from the pane's current position so it can scroll back up", () => {
    const { scroller, heading } = pane(-440, 900);
    scrollSectionIntoView(scroller, heading);
    expect(scroller.scrollTop).toBe(400);
  });

  it("keeps the heading's scroll margin above it", () => {
    const { scroller, heading } = pane(460);
    heading.style.scrollMarginTop = "16px";
    scrollSectionIntoView(scroller, heading);
    expect(scroller.scrollTop).toBe(384);
  });

  it("does nothing when the target is not inside the pane or either side is missing", () => {
    const scroller = document.createElement("div");
    scroller.style.overflowY = "auto";
    scroller.getBoundingClientRect = () => rect(60);
    const outside = document.createElement("h2");
    outside.getBoundingClientRect = () => rect(460);
    document.body.append(scroller, outside);

    scrollSectionIntoView(scroller, outside);
    scrollSectionIntoView(null, outside);
    scrollSectionIntoView(scroller, null);
    expect(scroller.scrollTop).toBe(0);
  });
});
