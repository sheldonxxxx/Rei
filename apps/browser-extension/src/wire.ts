// What the extension and Rei Link say to each other on the loopback socket (ws://127.0.0.1:47610–47619/extension),
// one JSON object per text frame. Rei Link forwards calls and events unchanged on the link's `browser` channel
// (docs/device-link.md, "The browser channel").

/** The ports Rei Link tries, first free one wins; the extension tries them in order. */
export const RELAY_PORTS = [47610, 47611, 47612, 47613, 47614, 47615, 47616, 47617, 47618, 47619] as const;
export const RELAY_PATH = "/extension";

export type ToRelay =
  /** First frame of an unpaired extension: the six-digit code Rei.app shows. */
  | { type: "pair"; code: string; browser: BrowserInfo; id: string }
  /** First frame of a paired extension. */
  | { type: "hello"; secret: string; browser: BrowserInfo }
  | { type: "result"; id: string; result: unknown }
  | { type: "error"; id: string; message: string }
  | { type: "event"; event: BrowserEvent }
  | { type: "ping" };

export type FromRelay =
  /** Pairing worked: keep the secret for the next hello. */
  | { type: "paired"; secret: string }
  /** The hello was accepted: calls may follow. `blocked`: origins the owner keeps from Rei. */
  | { type: "ready"; blocked: string[]; downloadDir?: string; settings?: BrowserSettings }
  /** The owner changed a browser setting (tab placement): apply it to new tabs. */
  | { type: "settings"; settings: BrowserSettings }
  /** The code or secret was wrong, or the pairing was removed; a refused secret is forgotten. */
  | { type: "refused"; reason: string }
  | { type: "blocked"; blocked: string[] }
  | { type: "call"; id: string; method: string; params: Record<string, unknown> }
  | { type: "pong" };

export type TabPlacement = "group" | "window";

export interface BrowserSettings {
  /** "group" opens in a collapsed, muted "Rei" group in the active window; "window" opens a separate window. */
  tabPlacement?: TabPlacement;
}

export interface BrowserInfo {
  /** "Chrome", "Edge", "Brave" and the like. */
  name: string;
  version: string;
  /** The extension's own version. */
  extension: string;
}

export type BrowserEvent =
  | { type: "tab.event"; tabId: string; method: string; params?: unknown; sessionId?: string }
  | { type: "tab.opened"; tabId: string; url: string; title: string; openerTabId: string }
  | { type: "tab.lent"; tabId: string; url: string; title: string }
  | { type: "tab.closed"; tabId: string; reason: string }
  | { type: "tab.takeoverContinue"; tabId: string }
  | { type: "download.started"; tabId: string; downloadId: number; name: string; totalBytes: number }
  | {
      type: "download";
      tabId: string;
      downloadId: number;
      state: "complete" | "interrupted";
      name: string;
      size: number;
      mediaType: string;
      path: string;
      error?: string;
    };
