/**
 * Keeps `--app-height` (on <html>) at the height of what the viewer can actually see.
 *
 * The shell is one viewport tall. On Safari `100dvh` alone is not dependable: a collapsing toolbar, an
 * on-screen keyboard, or a window resize can leave it shorter than the window, and the page then scrolls
 * the whole app into the empty space below it. The visual viewport is the ground truth for what is on
 * screen, so the shell follows it and the document itself never needs to scroll.
 *
 * Returns a function that stops following (used by tests; the app follows for its whole life).
 */
export function followVisibleViewport(target: Window = window): () => void {
  const viewport = target.visualViewport;
  if (!viewport) return () => {};
  const root = target.document.documentElement;
  let frame = 0;
  let applied = -1;

  const apply = () => {
    frame = 0;
    // A pinch zoom shrinks the visual viewport, but the app should still fill the space it was laid out in.
    if (viewport.scale !== 1) return;
    const height = Math.round(viewport.height);
    if (height < 1 || height === applied) return;
    applied = height;
    root.style.setProperty("--app-height", `${height}px`);
  };
  const schedule = () => {
    if (!frame) frame = target.requestAnimationFrame(apply);
  };

  apply();
  viewport.addEventListener("resize", schedule);
  viewport.addEventListener("scroll", schedule);
  target.addEventListener("resize", schedule);
  return () => {
    if (frame) target.cancelAnimationFrame(frame);
    viewport.removeEventListener("resize", schedule);
    viewport.removeEventListener("scroll", schedule);
    target.removeEventListener("resize", schedule);
  };
}
