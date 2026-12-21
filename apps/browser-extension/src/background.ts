// The extension's service worker: Chrome's APIs, the socket to Rei Link and the tabs Rei holds, wired together, and
// the popup's questions answered.

import type { BrowserInfo } from "@rei/device-pairing";
import type { ChromeApi } from "./chrome-api.ts";
import { type ConnectionState, RelayConnection, type SocketLike } from "./connection.ts";
import { type PopupRequest, type PopupStatus, popupStatus } from "./popup-protocol.ts";
import { TabRelay } from "./relay.ts";

export const IDLE_ALARM = "rei-idle-tabs";
const BADGE_COLOR = { ON: "#2563eb", RUN: "#d97706", WAIT: "#dc2626" } as const;
/** A browser action is many closely spaced CDP calls; keep RUN up between them instead of flashing ON. */
const RUN_HOLD_MS = 1_500;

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
  // Badge text and background colour are two async Chrome calls. Paint them one change at a time so they cannot cross.
  let badge: keyof typeof BADGE_COLOR | "" = "";
  let paintedText: keyof typeof BADGE_COLOR | "" = "";
  let paintedColor: string | undefined;
  let painting = false;
  let runHeld = false;
  let runTimer: ReturnType<typeof setTimeout> | undefined;
  const clearRunTimer = () => {
    if (runTimer !== undefined) {
      clearTimeout(runTimer);
      runTimer = undefined;
    }
  };
  const resetRun = () => {
    clearRunTimer();
    runHeld = false;
  };
  const paintBadge = async () => {
    if (painting) return;
    painting = true;
    try {
      while (badge !== paintedText) {
        const text = badge;
        const ops: Promise<unknown>[] = [];
        if (text === "") {
          ops.push(Promise.resolve(c.action.setBadgeText({ text })).catch(() => undefined));
        } else {
          const color = BADGE_COLOR[text];
          if (paintedColor !== color) {
            ops.push(Promise.resolve(c.action.setBadgeBackgroundColor({ color })).catch(() => undefined));
            paintedColor = color;
          }
          ops.push(Promise.resolve(c.action.setBadgeText({ text })).catch(() => undefined));
        }
        await Promise.all(ops);
        paintedText = text;
      }
    } finally {
      painting = false;
    }
  };
  const setBadge = (text: keyof typeof BADGE_COLOR | "") => {
    if (text === badge) return;
    badge = text;
    void paintBadge();
  };
  const updateBadge = () => {
    if (!relay) return;
    if (relay.activeTakeovers() > 0) setBadge("WAIT");
    else if (state.state !== "connected") setBadge("");
    else if (calls > 0 || runHeld) setBadge("RUN");
    else setBadge("ON");
  };
  const connection: RelayConnection = new RelayConnection({
    storage: c.storage.local,
    browser,
    extensionId: runtime.id,
    socket,
    onCall: async (method, params) => {
      // Idle title polling is not the agent driving the tab; do not flash RUN for it.
      const background = params.background === true;
      if (!background) {
        calls++;
        runHeld = true;
        clearRunTimer();
        updateBadge();
      }
      try {
        return await relay.call(method, params);
      } finally {
        if (!background) {
          calls--;
          if (calls === 0) {
            clearRunTimer();
            runTimer = setTimeout(() => {
              runTimer = undefined;
              runHeld = false;
              updateBadge();
            }, RUN_HOLD_MS);
          }
          updateBadge();
        }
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
      if (next.state !== "connected") resetRun();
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
      else if (request.type === "continueTakeover" && tabId !== undefined) {
        if (!relay.continueTakeover(tabId)) throw new Error("This tab is not waiting for takeover.");
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    return popupStatus(
      state,
      tabId === undefined ? undefined : relay.holds(tabId),
      error,
      tabId === undefined ? undefined : relay.takeoverOf(tabId),
    );
  };
  runtime.onMessage.addListener((message, _sender, reply) => {
    void answer(message as PopupRequest).then(reply);
    return true;
  });
  return {
    connection,
    relay,
    answer,
    stop: () => {
      stopRelay();
      resetRun();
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
