// Tabs of a browser that Rei reaches one tab at a time (ADR 0033), such as the owner's Chrome through the Rei extension,
// whose chrome.debugger attaches to single tabs and has no Target.* or Browser.* methods. The device CDP relay
// (src/node/device-cdp-relay.ts) makes a tab source look like a whole browser to Playwright.

/**
 * The address a window is opened with to take the tab the owner lent Rei (the Rei extension's "Lend this tab to Rei")
 * instead of opening a new one. Only a tab source with `adoptLent` understands it.
 */
export const LENT_URL = "about:blank#rei-lent";

export interface TabSize {
  width: number;
  height: number;
}

export interface OpenedTab {
  tabId: string;
  url: string;
  title: string;
}

export interface TabSource {
  /** Opens a tab (in its own window where the browser allows) and attaches to it. */
  open(url: string, size: TabSize): Promise<OpenedTab>;
  /** Takes the tab the owner lent most recently and attaches to it; rejects when none is waiting. */
  adoptLent?(): Promise<OpenedTab>;
  /** Closes a tab Rei opened; a lent tab is given back to the owner instead. */
  close(tabId: string): Promise<void>;
  resize(tabId: string, size: TabSize): Promise<void>;
  /**
   * One page-level CDP command for the tab. `sessionId` names a child session of the tab (an out-of-process frame or a
   * worker that the tab's own `Target.setAutoAttach` attached); without it the command is for the tab itself.
   * Rejects with an Error whose message is the CDP error message, and whose numeric `code` is the CDP code if known.
   */
  send(
    tabId: string,
    method: string,
    params?: object,
    sessionId?: string,
    options?: { background?: boolean },
  ): Promise<unknown>;
  /** Marks whether the owner is in an active takeover of this tab (the device extension shows local UI). */
  setTakeover?(tabId: string, active: boolean, details?: { reason?: string | null; agent?: string }): Promise<void>;
  /** CDP events of a tab, and of its child sessions with their `sessionId`. */
  onEvent(listener: (tabId: string, method: string, params: unknown, sessionId?: string) => void): () => void;
  /**
   * A page in one of the source's tabs opened another tab (`window.open`, a link to a new tab), which the source
   * attached: it becomes a target with that opener, and Playwright reports it as a popup.
   */
  onOpened(listener: (tab: OpenedTab, openerTabId: string) => void): () => void;
  /** A tab is gone: closed by the owner, taken back, or its debugger detached. */
  onClosed(listener: (tabId: string, reason: string) => void): () => void;
}
