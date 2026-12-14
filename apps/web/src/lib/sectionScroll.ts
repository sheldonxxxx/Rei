/** The space kept above a section after scrolling to it (content.css gives page headings `scroll-margin-top`). */
function scrollMarginTop(element: HTMLElement): number {
  const margin = Number.parseFloat(getComputedStyle(element).scrollMarginTop);
  return Number.isFinite(margin) ? margin : 0;
}

/**
 * Scrolls `target` to the top of `scroller`, and nothing else.
 *
 * `Element.scrollIntoView` walks every ancestor. A long transcript gives the app shell a large hidden scroll range,
 * so a section near the end of a preview asked the shell to scroll too, which shifted the whole screen and took the
 * chat header and the preview header off the top. Moving the named scroller by the section's own offset keeps the
 * move inside the pane the section lives in.
 */
export function scrollSectionIntoView(
  scroller: HTMLElement | null | undefined,
  target: HTMLElement | null | undefined,
): void {
  if (!scroller || !target || !scroller.contains(target)) return;
  const offset = target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scrollMarginTop(target);
  scroller.scrollTop += offset;
}
