// What the extension and Rei Link say to each other on the loopback socket (ws://127.0.0.1:47610–47619/extension),
// one JSON object per text frame. Rei Link forwards calls and events unchanged on the link's `browser` channel
// (docs/device-link.md, "The browser channel"). Pairing and every reconnect prove both sides with P-256 ECDH,
// PBKDF2/HKDF/HMAC-SHA256 and AES-GCM; neither the pairing code nor the long-lived secret crosses the socket in
// plaintext (apps/macos/ReiLink/BrowserPairing.swift).

/** The ports Rei Link tries, first free one wins; the extension tries them in order. */
export const RELAY_PORTS = [47610, 47611, 47612, 47613, 47614, 47615, 47616, 47617, 47618, 47619] as const;
export const RELAY_PATH = "/extension";

export type ToRelay =
  /** First frame of an unpaired extension: ephemeral ECDH public key, salt and nonce (never the code). */
  | { type: "pair"; id: string; browser: BrowserInfo; publicKey: string; salt: string; clientNonce: string }
  /** Pairing key-confirmation proof of the code-derived key. */
  | { type: "pair_auth"; hmac: string }
  /** First frame of a paired extension: extension id, browser info and fresh nonce (never the secret). */
  | { type: "hello"; extensionId: string; browser: BrowserInfo; clientNonce: string }
  /** Mutual key-confirmation proof of the stored pairing secret. */
  | { type: "auth"; hmac: string }
  | { type: "result"; id: string; result: unknown }
  | { type: "error"; id: string; message: string }
  | { type: "event"; event: BrowserEvent }
  | { type: "ping" };

export type FromRelay =
  /** Server ephemeral ECDH public key and key-confirmation proof for pairing. */
  | { type: "pair_challenge"; publicKey: string; serverNonce: string; hmac: string }
  /** Pairing accepted: the new long-lived secret, AES-GCM sealed under the ephemeral channel key. */
  | { type: "paired"; iv: string; ciphertext: string; tag: string }
  /** Server key-confirmation challenge for a reconnect. */
  | { type: "challenge"; serverNonce: string; hmac: string }
  /** The connection is authenticated: calls may follow. `blocked`: origins the owner keeps from Rei. */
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
