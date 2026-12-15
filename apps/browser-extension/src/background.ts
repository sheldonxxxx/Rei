// The extension's service worker: Chrome's APIs, the socket to Rei Link and the tabs Rei holds, wired together, and
// the popup's questions answered.
import type { ChromeApi } from "./chrome-api.ts";
import { type ConnectionState, RelayConnection, type SocketLike } from "./connection.ts";
import { type PopupRequest, type PopupStatus, popupStatus } from "./popup-protocol.ts";
import { TabRelay } from "./relay.ts";
import type { BrowserInfo } from "./wire.ts";

export const IDLE_ALARM = "rei-idle-tabs";
const BADGE_COLOR = { ON: "#2563eb", RUN: "#d97706", WAIT: "#dc2626" } as const;

interface Runtime {
  id: string;
  getManifest(): { version: string };
  getURL?(path: string): string;
  onMessage: {
    addListener(
      listener: (message: unknown, sender: unknown, reply: (answer: unknown) => void) => boolean | undefined,
    ): void;
  };
  onStartup: { addListener(listener: () => void): void };
}

/** "Chrome", "Edge", "Brave" and the like, with the major version, from the browser's own brands. */
export function browserInfo(
  nav: { userAgent: string; userAgentData?: { brands?: { brand: string; version: string }[] } },
  extension: string,
): BrowserInfo {
  const brands = (nav.userAgentData?.brands ?? []).filter((b) => !/not.?a.?brand|chromium/i.test(b.brand));
  const brand = brands[0];
  const known: Record<string, string> = { "Google Chrome": "Chrome", "Microsoft Edge": "Edge" };
  if (brand) return { name: known[brand.brand] ?? brand.brand, version: brand.version, extension };
  const version = /Chrome\/(\d+)/.exec(nav.userAgent)?.[1] ?? "";
  return { name: "Chrome", version, extension };
}

/** Builds and starts everything; the returned object answers the popup (and the tests). */
export function startExtension(
  c: ChromeApi,
  runtime: Runtime,
  browser: BrowserInfo,
  socket: (url: string) => SocketLike,
) {
  let state: ConnectionState = { state: "connecting" };
  let calls = 0;
  let relay!: TabRelay;
  let shown = "";
  const setBadge = (text: keyof typeof BADGE_COLOR | "") => {
    if (text === shown) return;
    shown = text;
    void Promise.resolve(c.action.setBadgeText({ text })).catch(() => undefined);
    if (text !== "") {
      void Promise.resolve(c.action.setBadgeBackgroundColor({ color: BADGE_COLOR[text] })).catch(() => undefined);
    }
  };
  const updateBadge = () => {
    if (!relay) return;
    if (relay.activeTakeovers() > 0) setBadge("WAIT");
    else if (calls > 0) setBadge("RUN");
    else if (state.state === "connected") setBadge("ON");
    else setBadge("");
  };
  const connection: RelayConnection = new RelayConnection({
    storage: c.storage.local,
    browser,
    extensionId: runtime.id,
    socket,
    onCall: async (method, params) => {
      calls++;
      updateBadge();
      try {
        return await relay.call(method, params);
      } finally {
        calls--;
        updateBadge();
      }
    },
    onBlocked: (blocked) => relay.setBlocked(blocked),
    onDownloadDir: (dir) => relay.setDownloadDir(dir),
    onSettings: (settings) => relay.setTabPlacement(settings.tabPlacement),
    onDisconnect: () => {
      void relay.releaseAll();
      updateBadge();
    },
    onState: (next) => {
      state = next;
      updateBadge();
    },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  });
  relay = new TabRelay(c, (event) => connection.event(event), Date.now, {
    onStateChange: () => updateBadge(),
  });
  const stopRelay = relay.start();
  const onAlarm = (alarm: { name: string }) => {
    if (alarm.name === IDLE_ALARM) void relay.reapIdle();
  };
  c.alarms.onAlarm.addListener(onAlarm);
  void (async () => {
    const existing = await Promise.resolve(c.alarms.get(IDLE_ALARM)).catch(() => undefined);
    if (existing) return;
    await Promise.resolve(c.alarms.create(IDLE_ALARM, { delayInMinutes: 5, periodInMinutes: 5 })).catch(
      () => undefined,
    );
  })();
  void relay.ready().then(async () => {
    await relay.reapIdle().catch(() => undefined);
    connection.start();
  });

  const answer = async (request: PopupRequest): Promise<PopupStatus> => {
    const tabId = request.tabId ?? (await c.tabs.query({ active: true, currentWindow: true }))[0]?.id;
    let error: string | undefined;
    try {
      if (request.type === "pair") await connection.pair(request.code);
      else if (request.type === "unpair") await connection.unpair();
      else if (request.type === "lend" && tabId !== undefined) {
        if (connection.state.state !== "connected")
          throw new Error("Rei is not connected. Turn on lending in Rei first.");
        await relay.lend(tabId);
      } else if (request.type === "takeBack" && tabId !== undefined) await relay.takeBack(tabId);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    return popupStatus(state, tabId === undefined ? undefined : relay.holds(tabId), error);
  };
  runtime.onMessage.addListener((message, sender, reply) => {
    const request = message as { type?: unknown; tabId?: unknown };
    if (request.type === "takeover-continue" && typeof request.tabId === "number") {
      const senderTabId = (sender as { tab?: { id?: unknown } } | undefined)?.tab?.id;
      if (typeof senderTabId === "number" && senderTabId !== request.tabId) {
        reply({ ok: false });
        return true;
      }
      const ok = relay.continueTakeover(request.tabId);
      reply({ ok });
      return true;
    }
    void answer(message as PopupRequest).then(reply);
    return true;
  });
  return {
    connection,
    relay,
    answer,
    stop: () => {
      stopRelay();
      c.alarms.onAlarm.removeListener(onAlarm);
    },
  };
}

// In the browser (not in the tests): start.
const browserChrome = (globalThis as { chrome?: ChromeApi & { runtime?: Runtime } }).chrome;
if (browserChrome?.runtime?.onMessage) {
  const nav = navigator as Navigator & { userAgentData?: { brands?: { brand: string; version: string }[] } };
  const runtime = browserChrome.runtime;
  startExtension(
    browserChrome,
    runtime,
    browserInfo(nav, runtime.getManifest().version),
    (url) => new WebSocket(url) as unknown as SocketLike,
  );
}
