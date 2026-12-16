export interface ScrollAnchor {
  id: string | null;
  top: number;
  fromBottom: number;
}

/**
 * Records the reader's current place in a scrollable message list right before older rows are prepended, preferring the
 * first visible item's viewport offset and falling back to distance from the bottom when layout geometry is unavailable.
 */
export function captureScrollAnchor(el: HTMLElement | null, listSelector: string): ScrollAnchor | null {
  if (!el) return null;
  const fromBottom = el.scrollHeight - el.scrollTop;
  const scrollerRect = el.getBoundingClientRect();
  if (scrollerRect.height > 0) {
    const items = el.querySelectorAll<HTMLElement>(`${listSelector} > li[data-msg-id]`);
    for (const item of items) {
      const rect = item.getBoundingClientRect();
      if (rect.bottom > scrollerRect.top) {
        return {
          id: item.dataset.msgId ?? null,
          top: rect.top - scrollerRect.top,
          fromBottom,
        };
      }
    }
  }
  return { id: null, top: 0, fromBottom };
}

/**
 * Restores the reader's scroll position after older rows prepend so the anchored message stays at the same visual
 * offset, remaining idempotent alongside native CSS scroll anchoring and concurrent tail updates.
 */
export function restoreScrollAnchor(el: HTMLElement | null, anchor: ScrollAnchor, listSelector: string): void {
  if (!el) return;
  const scrollerRect = el.getBoundingClientRect();
  if (anchor.id && scrollerRect.height > 0) {
    const items = el.querySelectorAll<HTMLElement>(`${listSelector} > li[data-msg-id]`);
    for (const item of items) {
      if (item.dataset.msgId === anchor.id) {
        const delta = item.getBoundingClientRect().top - scrollerRect.top - anchor.top;
        if (Math.abs(delta) > 0.5) el.scrollTop += delta;
        return;
      }
    }
  }
  el.scrollTop = el.scrollHeight - anchor.fromBottom;
}
