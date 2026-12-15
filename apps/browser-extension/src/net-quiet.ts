// Scoped, observe-only network activity tracking for agent-held tabs (ticket 04). It is armed for 5 seconds after a
// main-frame commit and emits `net.quiet` when dynamic requests have settled. Static subresources (images, fonts and
// stylesheets) and requests that stay open >1s (long-polls, SSE, streaming fetches) are ignored.
import type { ChromeApi, WebRequestDetails } from "./chrome-api.ts";

export const NET_QUIET_EVENT = "net.quiet";
export const NET_QUIET_ARM_MS = 5_000;
export const NET_QUIET_LONG_REQUEST_MS = 1_000;
export const NET_QUIET_SETTLE_MS = 100;
const IGNORED_TYPES = new Set(["image", "font", "stylesheet", "websocket"]);
const WEB_REQUEST_FILTER = { urls: ["http://*/*", "https://*/*"] };

interface ActiveRequest {
  timer: ReturnType<typeof setTimeout>;
}

interface TabNet {
  armedUntil: number;
  active: Map<string, ActiveRequest>;
  quiet: boolean;
  quietTimer: ReturnType<typeof setTimeout> | undefined;
  expiryTimer: ReturnType<typeof setTimeout> | undefined;
}

export interface NetQuietDeps {
  webRequest: ChromeApi["webRequest"];
  /** Only agent-held tabs are ever tracked. */
  isHeld(tabId: number): boolean;
  onQuiet(tabId: number): void;
  now?: () => number;
}

export class NetQuietTracker {
  readonly #deps: NetQuietDeps;
  readonly #now: () => number;
  readonly #tabs = new Map<number, TabNet>();

  constructor(deps: NetQuietDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
  }

  /** Starts observing webRequest. Returns the stop function. */
  start(): () => void {
    const request = this.#deps.webRequest;
    const before = (details: WebRequestDetails) => this.#before(details);
    const done = (details: WebRequestDetails) => this.#done(details);
    request.onBeforeRequest.addListener(before, WEB_REQUEST_FILTER);
    request.onCompleted.addListener(done, WEB_REQUEST_FILTER);
    request.onErrorOccurred.addListener(done, WEB_REQUEST_FILTER);
    return () => {
      request.onBeforeRequest.removeListener(before);
      request.onCompleted.removeListener(done);
      request.onErrorOccurred.removeListener(done);
      this.clear();
    };
  }

  /** Arms tracking for a main-frame commit on an agent-held tab; disarms any previous window for that tab. */
  arm(tabId: number): void {
    if (!this.#deps.isHeld(tabId)) return;
    this.disarm(tabId);
    const now = this.#now();
    const state: TabNet = {
      armedUntil: now + NET_QUIET_ARM_MS,
      active: new Map(),
      quiet: false,
      quietTimer: undefined,
      expiryTimer: undefined,
    };
    this.#tabs.set(tabId, state);
    state.expiryTimer = setTimeout(() => {
      if (this.#tabs.get(tabId) !== state) return;
      if (state.active.size === 0 && !state.quiet) this.#emitQuiet(tabId, state);
      this.disarm(tabId);
    }, NET_QUIET_ARM_MS);
    this.#scheduleQuiet(tabId, state);
  }

  disarm(tabId: number): void {
    const state = this.#tabs.get(tabId);
    if (!state) return;
    this.#tabs.delete(tabId);
    if (state.quietTimer !== undefined) clearTimeout(state.quietTimer);
    if (state.expiryTimer !== undefined) clearTimeout(state.expiryTimer);
    for (const request of state.active.values()) clearTimeout(request.timer);
    state.active.clear();
  }

  clear(): void {
    for (const tabId of [...this.#tabs.keys()]) this.disarm(tabId);
  }

  #before(details: WebRequestDetails): void {
    const state = this.#tabs.get(details.tabId);
    if (!state || !this.#deps.isHeld(details.tabId)) return;
    const now = this.#now();
    if (now > state.armedUntil) {
      this.disarm(details.tabId);
      return;
    }
    if (details.type && IGNORED_TYPES.has(details.type)) return;
    if (state.active.has(details.requestId)) return;
    if (state.quietTimer !== undefined) {
      clearTimeout(state.quietTimer);
      state.quietTimer = undefined;
    }
    state.quiet = false;
    const entry: ActiveRequest = {
      timer: setTimeout(() => this.#requestDone(details.tabId, details.requestId), NET_QUIET_LONG_REQUEST_MS),
    };
    state.active.set(details.requestId, entry);
  }

  #done(details: WebRequestDetails): void {
    this.#requestDone(details.tabId, details.requestId);
  }

  #requestDone(tabId: number, requestId: string): void {
    const state = this.#tabs.get(tabId);
    const entry = state?.active.get(requestId);
    if (!state || !entry) return;
    clearTimeout(entry.timer);
    state.active.delete(requestId);
    // Completion and the 1s timeout both stop tracking; a longer request is ignored instead of blocking quiet.
    if (state.active.size === 0) this.#scheduleQuiet(tabId, state);
  }

  #scheduleQuiet(tabId: number, state: TabNet): void {
    if (state.active.size > 0 || state.quiet) return;
    if (state.quietTimer !== undefined) clearTimeout(state.quietTimer);
    state.quietTimer = setTimeout(() => {
      state.quietTimer = undefined;
      if (this.#tabs.get(tabId) !== state || state.active.size > 0 || state.quiet) return;
      if (this.#now() > state.armedUntil) return;
      this.#emitQuiet(tabId, state);
    }, NET_QUIET_SETTLE_MS);
  }

  #emitQuiet(tabId: number, state: TabNet): void {
    state.quiet = true;
    this.#deps.onQuiet(tabId);
  }
}
