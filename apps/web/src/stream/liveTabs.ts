// Which of Rei's open tabs hold live streams. A browser allows six connections to one address over HTTP/1.1, for all
// tabs together, and every live tab keeps two of them open for as long as it lives: with three, nothing else gets
// through, not even an answer to a tab that shows as connected. So only tabs you can see stay live, plus the one you
// left last, until another tab needs the room.

const CHANNEL = "rei:live-tab";

export interface LiveTab {
  /** Whether to open now. A tab opened in the background waits until you look at it. */
  active: boolean;
  stop(): void;
}

/**
 * Calls `pause` when this tab should let go of its connection, and `resume` when you come back to it. Both can be called
 * again in the same state.
 */
export function joinLiveTabs(pause: () => void, resume: () => void): LiveTab {
  if (typeof document === "undefined" || typeof window === "undefined") return { active: true, stop() {} };
  const channel = typeof BroadcastChannel === "undefined" ? undefined : new BroadcastChannel(CHANNEL);
  const visible = () => document.visibilityState !== "hidden";
  const claim = () => channel?.postMessage("claim");
  const show = () => {
    if (!visible()) return;
    claim();
    resume();
  };
  if (channel)
    channel.onmessage = () => {
      if (!visible()) pause();
    };
  document.addEventListener("visibilitychange", show);
  // A page kept for the Back button would keep its connections too.
  window.addEventListener("pagehide", pause);
  window.addEventListener("pageshow", show);
  if (visible()) claim();
  return {
    active: visible(),
    stop() {
      channel?.close();
      document.removeEventListener("visibilitychange", show);
      window.removeEventListener("pagehide", pause);
      window.removeEventListener("pageshow", show);
    },
  };
}
