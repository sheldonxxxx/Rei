// The browser windows of the sessions: who has one, the cap, which one gives way, who waits, what the page showed
// the agent between its calls, and whether the browser is "in use" (the egress proxy asks). The portable core: the
// driver (DevTools in production, a fake in tests) is the only thing that touches a browser.

import type { TaintLabel } from "@rei/protocol";
import type { StagedFile } from "../storage/upload-spool.ts";
import type { ApprovalStore } from "../store/approvals.ts";
import type { AppStore } from "../store/store.ts";
import type { TakeoverStore } from "../store/takeovers.ts";
import type { Clock } from "../util/clock.ts";
import type { Logger } from "../util/log.ts";
import type { DeviceDownload } from "./device-tab-source.ts";
import {
  BrowserActionError,
  type BrowserDriver,
  type BrowserGeolocation,
  type BrowserSnapshot,
  type CapturedDownload,
  type ConsoleEntry,
  type DriverEvent,
  type InspectionKind,
  type NetworkEntry,
  type PageInfo,
} from "./driver.ts";
import { redactConsoleEntry, redactNetworkEntry, SecretRedactor } from "./redaction.ts";
import { replacementRef, type SnapshotTarget, type SnapshotView, uniqueSnapshotTarget } from "./snapshot-view.ts";
import { LENT_URL } from "./tab-source.ts";

export interface BrowserConfig {
  /** Windows open at once in Rei's own browser (default 3). Device windows count apart (`maxDeviceWindows`). */
  maxWindows: number;
  /** Windows open at once in the owner's browser on one linked device (default 3). */
  maxDeviceWindows: number;
  /** How long a call waits for a window to free up (default 120 s) before the busy error. */
  busyWaitMs: number;
  /** How often a waiting call looks again (a run that ended frees its window without telling anyone). */
  busyPollMs: number;
  /** How long a call that was already running waits for a takeover that began under it to end (default 15 min). */
  takeoverWaitMs: number;
  /** The browser counts as in use this long after a tool call or an input (default 60 s). */
  activityMs: number;
  /** The session's page (url, title) is pushed at most this often (default 1 s). */
  pageThrottleMs: number;
  /** A window nobody used for this long is closed (default 60 min); 0 keeps windows until something else closes them. */
  idleMs: number;
}
/** How often the service looks for idle windows. */
export const IDLE_CHECK_MS = 60_000;
export const DEFAULT_BROWSER_CONFIG: BrowserConfig = {
  maxWindows: 3,
  maxDeviceWindows: 3,
  busyWaitMs: 120_000,
  busyPollMs: 1_000,
  takeoverWaitMs: 15 * 60_000,
  activityMs: 60_000,
  pageThrottleMs: 1_000,
  idleMs: 60 * 60_000,
};

/** An error whose message is meant for the model as it stands. */
export class BrowserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrowserError";
  }
}

/** A download handed to the Library saver (bytes, or a verified staged file stream). */
export interface BrowserServiceDownload {
  downloadId?: string | number;
  name: string;
  size: number;
  mediaType: string;
  path: string;
  state?: "complete" | "interrupted";
  error?: string;
  file?: Uint8Array;
  staged?: StagedFile;
  fileError?: string;
}

/** The Library result of a finished/blocked download, returned by browser_download and waitForDownload. */
export interface DownloadOutcome {
  saved: boolean;
  name: string;
  mediaType: string;
  size: number;
  fileId?: string;
  versionId?: string;
  attachmentId?: string;
  path?: string;
  error?: string;
}

type BrowserServiceSave = (
  sessionId: string,
  download: BrowserServiceDownload,
) => Promise<{
  id: string;
  fileId?: string;
  versionId?: string;
  name?: string;
  mediaType?: string;
  size?: number;
}>;

interface DownloadWaiter {
  resolve(result: DownloadOutcome): void;
  reject(error: Error): void;
}

interface ActiveDownload {
  downloadId?: string | number;
  name: string;
  totalBytes: number;
  startedAt: number;
}

const MAX_NETWORK_ENTRIES = 100;
const MAX_CONSOLE_ENTRIES = 200;

interface SessionInspection {
  redactor: SecretRedactor;
  network: NetworkEntry[];
  console: ConsoleEntry[];
  active: Set<InspectionKind>;
  starting: Map<InspectionKind, Promise<void>>;
  release: Map<InspectionKind, () => Promise<void>>;
}

/** A linked device lending its browser. */
export interface DeviceBrowserEntry {
  deviceId: string;
  /** The device's name, as the owner set it (e.g. "Mac mini"). */
  label: string;
  /** The browser's name (e.g. "Chrome"). */
  browser: string;
}

/** Per-window page note backlog cap; oldest notes are dropped with a summary line. */
export const MAX_WINDOW_NOTES = 50;

interface Win {
  /** The linked device whose browser the window is in; undefined for Rei's own browser. */
  device: string | undefined;
  url: string;
  title: string;
  /** Hosts this session opened with browser_open (or was allowed to): a private session's navigation stays inside them. */
  hosts: Set<string>;
  inflight: number;
  /** When the window was last used or last busy (see `sweep`). */
  lastUsed: number;
  lastEmit: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** What the page did since the agent's last call (a dialog, a blocked navigation), told with the next result. */
  notes: string[];
  droppedNotes: number;
  /** Document generation where a transient interstitial already had its one bounded settle wait. */
  transientSettledGeneration: number | undefined;
  /** Origin currently granted a per-window geolocation override (cleared on cross-origin navigation). */
  geolocationOrigin: string | null;
}

const LOST: Record<Extract<DriverEvent, { type: "closed" }>["reason"], string> = {
  closed: "The browser window was closed. Open the page again with browser_open.",
  crashed: "The browser window was closed. Open the page again with browser_open.",
  restarted: "The browser restarted, so the page is gone. Open it again with browser_open.",
  offline: "The device went offline, so the page is gone. Open it again with browser_open once the device is back.",
  withdrawn: "The device stopped lending its browser, so the page is gone.",
};

const BROWSER_CONNECTOR = "browser";
const BROWSER_OPEN = "open";
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const bareHost = (host: string): string => host.replace(/^www\./, "");

/** The origin of an http(s) page; null for any other. */
const siteOf = (url: string): string | null => {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : null;
  } catch {
    return null;
  }
};

/** The host of an http(s) page, for the sites a lent tab's window may stay on. */
const hostsOf = (url: string): string[] => {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? [u.hostname.toLowerCase()] : [];
  } catch {
    return [];
  }
};

export class BrowserService {
  readonly driver: BrowserDriver;
  readonly config: BrowserConfig;
  readonly #store: AppStore;
  readonly #approvals: ApprovalStore;
  readonly #takeovers: TakeoverStore;
  readonly #devices: (() => DeviceBrowserEntry[]) | undefined;
  readonly #saveDownload: BrowserServiceSave | undefined;
  readonly #downloadLimit: (() => number) | undefined;
  readonly #clock: Clock;
  readonly #log: Logger;
  /** In least-recently-used order: the first entry gives way first. */
  readonly #wins = new Map<string, Win>();
  /** Sessions whose driver control state is lifted (active takeover or pending device handoff). */
  readonly #control = new Set<string>();
  readonly #waiters = new Set<() => void>();
  readonly #listeners = new Set<(event: DriverEvent) => void>();
  readonly #lost = new Map<string, string>();
  readonly #snapshots = new Map<string, { view: SnapshotView; text: string; filterKey: string }>();
  /** What the agent last saw of the page (kept through a takeover, so the next diff shows what the user did). */
  readonly #baselines = new Map<string, BrowserSnapshot>();
  readonly #downloadWaiters = new Map<string, Set<DownloadWaiter>>();
  readonly #recentDownloads = new Map<string, { at: number; result: DownloadOutcome; consumed: boolean }>();
  readonly #activeDownloads = new Map<string, ActiveDownload>();
  /** Per-window redacted network/console buffers and on-demand capture handles. */
  readonly #inspection = new Map<string, SessionInspection>();
  #lock: Promise<unknown> = Promise.resolve();
  #lastActivity = Number.NEGATIVE_INFINITY;
  #off: (() => void) | undefined;
  #sweeper: ReturnType<typeof setInterval> | undefined;
  /** Set by the takeover service: a window went away while the session had a takeover open. */
  onWindowClosed: ((sessionId: string, reason: string) => void) | undefined;
  /** Set by the takeover service: the page changed (for the takeover's record). */
  onPage: ((sessionId: string, page: PageInfo) => void) | undefined;
  /** Set by the takeover service: the owner pressed Continue on the in-Chrome takeover card. */
  onTakeoverContinue: ((sessionId: string) => void) | undefined;
  /** Set by the host: someone is watching the session's window in the live view. */
  watched: ((sessionId: string) => boolean) | undefined;

  constructor(deps: {
    driver: BrowserDriver;
    store: AppStore;
    approvals: ApprovalStore;
    takeovers: TakeoverStore;
    clock: Clock;
    log: Logger;
    config?: Partial<BrowserConfig>;
    /** The owners' browsers lent by linked devices right now (ADR 0033); absent when the host cannot use them. */
    devices?: () => DeviceBrowserEntry[];
    /** Saves a file a browser downloaded as a Library file in the chat's files. */
    saveDownload?: BrowserServiceSave;
    /** The largest download a device sends (bytes), for the notice about one it kept. */
    downloadLimitBytes?: () => number;
  }) {
    this.#saveDownload = deps.saveDownload;
    this.#downloadLimit = deps.downloadLimitBytes;
    this.driver = deps.driver;
    this.#devices = deps.devices;
    this.#store = deps.store;
    this.#approvals = deps.approvals;
    this.#takeovers = deps.takeovers;
    this.#clock = deps.clock;
    this.#log = deps.log;
    this.config = { ...DEFAULT_BROWSER_CONFIG, ...deps.config };
    this.#off = this.driver.onEvent((event) => this.#onDriverEvent(event));
  }

  /** The state the PWA starts from after a restart: no window survives it, so no session shows one (a takeover still waiting keeps its card). */
  start(): void {
    for (const id of this.#store.sessions.sessionsWithBrowser())
      if (!this.#takeovers.openFor(id)) this.#store.setBrowser(id, null);
  }

  async stop(): Promise<void> {
    this.#off?.();
    this.#stopSweeper();
    for (const win of this.#wins.values()) if (win.timer) clearTimeout(win.timer);
    for (const sessionId of [...this.#inspection.keys()]) this.#disposeInspection(sessionId);
    this.#wins.clear();
    this.#control.clear();
    await this.driver.close().catch(() => undefined);
    this.#wake();
  }

  // ---- events --------------------------------------------------------------------------------------------------------

  geolocationOrigin(sessionId: string): string | null {
    return this.#wins.get(sessionId)?.geolocationOrigin ?? null;
  }

  async setGeolocation(sessionId: string, location: BrowserGeolocation | null, origin?: string): Promise<void> {
    const win = this.#wins.get(sessionId);
    if (!win) return;
    if (location === null) {
      win.geolocationOrigin = null;
      await this.driver.setGeolocation?.(sessionId, null);
      return;
    }
    const targetOrigin = origin ?? null;
    win.geolocationOrigin = targetOrigin;
    await this.driver.setGeolocation?.(sessionId, location, targetOrigin ?? undefined);
  }

  /** Every driver event, for the live view; `key` is the session id. */
  onEvent(listener: (event: DriverEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #onDriverEvent(event: DriverEvent): void {
    const win = this.#wins.get(event.key);
    switch (event.type) {
      case "page":
        if (win) {
          this.#pageAt(event.key, win, event);
          this.#pushPage(event.key, win);
          this.onPage?.(event.key, { url: event.url, title: event.title });
        }
        break;
      case "closed": {
        const lost = win
          ? event.detail
            ? `${event.detail} Open a page again with browser_open.`
            : LOST[event.reason]
          : LOST[event.reason];
        if (win) {
          if (win.timer) clearTimeout(win.timer);
          this.#wins.delete(event.key);
          this.#control.delete(event.key);
          this.#snapshots.delete(event.key);
          this.#baselines.delete(event.key);
          this.#disposeInspection(event.key);
          this.#lost.set(event.key, lost);
          // "restarted": the driver already let go of the connection. Otherwise this may have been the last window.
          if (event.reason !== "restarted") this.#releaseIfEmpty(win.device);
          if (!this.#takeovers.openFor(event.key)) this.#store.setBrowser(event.key, null);
          // Reason "restarted": a takeover still waiting survives it (its window is opened again when you start it); an active one cannot.
          this.onWindowClosed?.(event.key, event.reason);
          this.#log.debug("browser.window_closed", { sessionId: event.key, reason: event.reason });
          this.#wake();
          if (this.#wins.size === 0) this.#stopSweeper();
        }
        this.#failDownloadWaiters(event.key, lost);
        break;
      }
      case "dialog":
        if (win && event.handled)
          this.#pushNote(
            win,
            `The page showed ${event.kind === "alert" ? "an alert" : `a ${event.kind} dialog`} "${clip(event.message, 200)}"; it was ${event.accepted ? "accepted" : "dismissed"}.`,
          );
        break;
      case "popup":
        if (win && !this.#control.has(event.key))
          this.#pushNote(
            win,
            `The page tried to open a new window: ${clip(event.url, 200)}. It was closed. Open the address with browser_open if you need it.`,
          );
        break;
      case "blocked":
        if (win)
          this.#pushNote(win, `Navigation to ${event.host} was blocked: use browser_open to open it explicitly.`);
        break;
      case "note":
        if (win) this.#pushNote(win, event.text);
        break;
      case "takeoverContinue":
        if (win) this.onTakeoverContinue?.(event.key);
        break;
      case "download.started":
        if (win) this.downloadStarted(event.key, event);
        break;
      case "download":
        if (win)
          void this.download(event.key, {
            ...(event.download.downloadId ? { downloadId: event.download.downloadId } : {}),
            name: event.download.name,
            size: event.download.size,
            mediaType: event.download.mediaType,
            path: event.download.path,
            state: event.download.state,
            ...(event.download.error ? { error: event.download.error } : {}),
            ...(event.file ? { file: event.file } : {}),
          });
        break;
      case "network": {
        const state = this.#inspection.get(event.key);
        if (!win || this.#control.has(event.key) || !state?.active.has("network")) break;
        state.network.push(redactNetworkEntry(state.redactor, event.entry));
        if (state.network.length > MAX_NETWORK_ENTRIES)
          state.network.splice(0, state.network.length - MAX_NETWORK_ENTRIES);
        break;
      }
      case "console": {
        const state = this.#inspection.get(event.key);
        if (!win || this.#control.has(event.key) || !state?.active.has("console")) break;
        state.console.push(redactConsoleEntry(state.redactor, event.entry));
        if (state.console.length > MAX_CONSOLE_ENTRIES)
          state.console.splice(0, state.console.length - MAX_CONSOLE_ENTRIES);
        break;
      }
      default:
        break;
    }
    for (const listener of this.#listeners) listener(event);
  }

  /**
   * What the window shows now. A location given for a site ends when the window goes to another one. While that site is
   * still being opened the page before may report a new title or address: it is not a move, so the location stays.
   */
  #pageAt(sessionId: string, win: Win, page: PageInfo): void {
    const from = siteOf(win.url);
    const to = siteOf(page.url);
    win.url = page.url;
    win.title = page.title;
    if (win.geolocationOrigin === null || to === win.geolocationOrigin || to === from) return;
    win.geolocationOrigin = null;
    void this.driver.setGeolocation?.(sessionId, null)?.catch(() => undefined);
  }

  /** Pushes the window's page to the session (at most once per throttle interval, the last value wins). */
  #pushPage(sessionId: string, win: Win, now = false): void {
    const send = () => {
      win.timer = undefined;
      win.lastEmit = this.#clock.now();
      this.#store.setBrowser(sessionId, this.#shown(win));
    };
    if (win.timer) clearTimeout(win.timer);
    win.timer = undefined;
    const wait = win.lastEmit + this.config.pageThrottleMs - this.#clock.now();
    if (now || wait <= 0) return send();
    win.timer = setTimeout(send, wait);
    (win.timer as { unref?: () => void }).unref?.();
  }

  // ---- reads ---------------------------------------------------------------------------------------------------------

  hasWindow(sessionId: string): boolean {
    return this.#wins.has(sessionId);
  }
  windowCount(): number {
    return this.#wins.size;
  }
  page(sessionId: string): PageInfo | undefined {
    const win = this.#wins.get(sessionId);
    return win ? { url: win.url, title: win.title } : undefined;
  }

  /** What to tell a call that finds no window: why it is gone, if the service knows. */
  noWindowMessage(sessionId: string): string {
    return this.#lost.get(sessionId) ?? "No page is open. Call browser_open first.";
  }

  /** The linked devices lending their browser now. */
  deviceBrowsers(): DeviceBrowserEntry[] {
    return this.#devices?.() ?? [];
  }

  /**
   * The device browser `on` names, by id or label (case-insensitive), or the sentence telling the agent which ones it
   * can use.
   */
  findDeviceBrowser(on: string): DeviceBrowserEntry | { error: string } {
    const all = this.deviceBrowsers();
    const want = on.trim().toLowerCase();
    const hit = all.find((d) => d.deviceId.toLowerCase() === want) ?? all.find((d) => d.label.toLowerCase() === want);
    if (hit) return hit;
    if (all.length === 0)
      return { error: "No linked device is lending its browser now. Leave out on to use your own browser." };
    const names = all.map((d) => `${d.browser} on ${JSON.stringify(d.label)}`).join("; ");
    return { error: `No device named ${JSON.stringify(on)} is lending its browser now. Online: ${names}.` };
  }

  /** A download began in the session's window: waiters and timeout messages can name it. */
  downloadStarted(sessionId: string, info: { downloadId?: string | number; name: string; totalBytes: number }): void {
    this.#activeDownloads.set(sessionId, {
      ...(info.downloadId !== undefined ? { downloadId: info.downloadId } : {}),
      name: info.name || "download",
      totalBytes: info.totalBytes,
      startedAt: this.#clock.now(),
    });
  }

  /**
   * A file the session's browser downloaded: saved as a Library file in the chat's files, and the agent hears
   * of it with its next browser call. One too large/failed stays on the device/not in Library, and the notice says so.
   */
  async download(sessionId: string, download: DeviceDownload | BrowserServiceDownload): Promise<DownloadOutcome> {
    const deviceId = this.#wins.get(sessionId)?.device;
    const label =
      deviceId === undefined
        ? undefined
        : (this.deviceBrowsers().find((d) => d.deviceId === deviceId)?.label ?? "the device");
    const where = download.path ? ` at ${download.path}` : "";
    const name = download.name || "download";
    const quoted = JSON.stringify(name);
    const path = download.path ?? "";
    const failureReason =
      download.error ??
      download.fileError ??
      (download.state === "interrupted" ? "The download was interrupted." : undefined);
    let outcome: DownloadOutcome;
    let text: string;
    try {
      if (download.state === "interrupted" || (failureReason && !download.file && !download.staged)) {
        const why = failureReason ?? "The download was interrupted.";
        const actionable =
          download.state === "interrupted" || download.error || download.fileError
            ? `The download did not finish (${why}). If the page needed a prompt or sign-in, call browser_takeover.`
            : why;
        outcome = {
          saved: false,
          name,
          mediaType: download.mediaType || "application/octet-stream",
          size: download.size,
          path,
          error: actionable,
        };
        text =
          deviceId !== undefined
            ? `Downloaded ${quoted} on ${label}${where}; it did not reach the Library (${why}).`
            : `Downloaded ${quoted}; it did not reach the Library (${why}).`;
        this.#log.info("browser.device_download_kept", { sessionId, size: download.size });
      } else if ((download.file || download.staged) && this.#saveDownload) {
        try {
          const saved = await this.#saveDownload(sessionId, download);
          const savedName = saved.name ?? name;
          const savedMedia = saved.mediaType ?? download.mediaType ?? "application/octet-stream";
          const savedSize = saved.size ?? download.size;
          outcome = {
            saved: true,
            name: savedName,
            mediaType: savedMedia,
            size: savedSize,
            ...(saved.fileId || saved.versionId
              ? { fileId: saved.fileId ?? saved.id, versionId: saved.versionId ?? saved.id }
              : {}),
            attachmentId: saved.id,
            ...(path ? { path } : {}),
          };
          text =
            deviceId !== undefined
              ? `Downloaded ${quoted} (Library file ${saved.fileId ?? saved.id}), also saved on ${label}${where}.`
              : `Downloaded ${quoted} (Library file ${saved.fileId ?? saved.id}) into the Library.`;
          this.#log.info(deviceId !== undefined ? "browser.device_download_saved" : "browser.download_saved", {
            sessionId,
            size: savedSize,
          });
        } catch (error) {
          const detail = error instanceof Error ? error.message : "it failed";
          outcome = {
            saved: false,
            name,
            mediaType: download.mediaType || "application/octet-stream",
            size: download.size,
            path,
            error: `it could not be saved to the Library: ${detail}`,
          };
          text =
            deviceId !== undefined
              ? `Downloaded ${quoted} on ${label}${where}, but it could not be saved to the Library: ${detail}`
              : `Downloaded ${quoted}, but it could not be saved to the Library: ${detail}`;
          this.#log.warn(deviceId !== undefined ? "browser.device_download_failed" : "browser.download_failed", {
            sessionId,
            error: error instanceof Error ? error.name : "error",
          });
        }
      } else {
        const limit = this.#downloadLimit?.();
        const why =
          limit !== undefined && download.size > limit
            ? `larger than ${Math.round(limit / (1024 * 1024))} MiB`
            : (failureReason ?? "it did not arrive");
        outcome = {
          saved: false,
          name,
          mediaType: download.mediaType || "application/octet-stream",
          size: download.size,
          path,
          error: why,
        };
        text =
          deviceId !== undefined
            ? `Downloaded ${quoted} on ${label}${where}; kept on ${label} only (${why}), so it is not in the Library.`
            : `Downloaded ${quoted}; it could not be saved to the Library (${why}).`;
        this.#log.info(deviceId !== undefined ? "browser.device_download_kept" : "browser.download_kept", {
          sessionId,
          size: download.size,
        });
      }
    } finally {
      await download.staged?.dispose().catch(() => undefined);
    }
    this.note(sessionId, text);
    this.#finishDownload(sessionId, outcome);
    return outcome;
  }

  /** Saves a resource captured in-page (`browser_download(url)`) directly into the Library. */
  async saveCapturedDownload(sessionId: string, captured: CapturedDownload): Promise<DownloadOutcome> {
    if (!this.#saveDownload) throw new BrowserError("Saving downloads to the Library is not available.");
    const limit = this.#downloadLimit?.();
    if (limit !== undefined && captured.bytes.length > limit)
      throw new BrowserError(
        `That file is larger than the ${Math.max(1, Math.round(limit / (1024 * 1024)))} MiB download limit.`,
      );
    const name = captured.name || "download";
    try {
      const saved = await this.#saveDownload(sessionId, {
        name,
        mediaType: captured.mediaType || "application/octet-stream",
        size: captured.bytes.length,
        path: captured.url,
        state: "complete",
        file: captured.bytes,
      });
      const outcome: DownloadOutcome = {
        saved: true,
        name: saved.name ?? name,
        mediaType: saved.mediaType ?? captured.mediaType ?? "application/octet-stream",
        size: saved.size ?? captured.bytes.length,
        ...(saved.fileId || saved.versionId
          ? { fileId: saved.fileId ?? saved.id, versionId: saved.versionId ?? saved.id }
          : {}),
        attachmentId: saved.id,
      };
      this.#log.info("browser.download_saved", { sessionId, size: outcome.size });
      return outcome;
    } catch (error) {
      throw new BrowserError(
        `Could not save the file to the Library: ${error instanceof Error ? error.message : "it failed"}`,
      );
    }
  }

  /** Waits for an in-flight or newly started download to finish transferring and saving into Library. */
  async waitForDownload(sessionId: string, timeoutMs: number, signal?: AbortSignal): Promise<DownloadOutcome> {
    if (signal?.aborted) throw new BrowserError("The call was cancelled.");
    const recent = this.#recentDownloads.get(sessionId);
    if (recent && !recent.consumed && this.#clock.now() - recent.at < 60_000) {
      recent.consumed = true;
      return recent.result;
    }
    return new Promise<DownloadOutcome>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const set = this.#downloadWaiters.get(sessionId);
        set?.delete(waiter);
        if (set && set.size === 0) this.#downloadWaiters.delete(sessionId);
      };
      const waiter: DownloadWaiter = {
        resolve: (result) => {
          cleanup();
          resolve(result);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      };
      const onAbort = () => waiter.reject(new BrowserError("The call was cancelled."));
      const set = this.#downloadWaiters.get(sessionId) ?? new Set<DownloadWaiter>();
      this.#downloadWaiters.set(sessionId, set);
      set.add(waiter);
      timer = setTimeout(() => {
        const active = this.#activeDownloads.get(sessionId);
        const seconds = Math.max(1, Math.round(timeoutMs / 1_000));
        waiter.reject(
          new BrowserError(
            active
              ? `The download did not finish within ${seconds} s. Try browser_wait with download=true again, or check the page.`
              : `No download started within ${seconds} s. If the page opened a Save dialog or prompt, call browser_takeover so the user can handle it, or use browser_download with a url.`,
          ),
        );
      }, timeoutMs);
      (timer as { unref?: () => void }).unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  #finishDownload(sessionId: string, result: DownloadOutcome): void {
    this.#activeDownloads.delete(sessionId);
    const waiters = [...(this.#downloadWaiters.get(sessionId) ?? [])];
    this.#downloadWaiters.delete(sessionId);
    this.#recentDownloads.set(sessionId, {
      at: this.#clock.now(),
      result,
      consumed: waiters.length > 0,
    });
    for (const waiter of waiters) waiter.resolve(result);
  }

  /** The window or session ended: a download wait fails now instead of hanging until its timeout. */
  #failDownloadWaiters(sessionId: string, message: string): void {
    const waiters = [...(this.#downloadWaiters.get(sessionId) ?? [])];
    this.#downloadWaiters.delete(sessionId);
    this.#activeDownloads.delete(sessionId);
    this.#recentDownloads.delete(sessionId);
    for (const waiter of waiters) waiter.reject(new BrowserError(message));
  }

  /** Forwarded to the routed driver for explicit browser_download downloads. */
  armDownload(sessionId: string): void {
    // A prior finished download still waiting to be consumed is not the one this click is about to start.
    const recent = this.#recentDownloads.get(sessionId);
    if (recent) recent.consumed = true;
    this.driver.armDownload(sessionId);
  }

  /** The linked device whose browser the session's window is in; undefined for Rei's own browser or no window. */
  deviceOf(sessionId: string): string | undefined {
    return this.#wins.get(sessionId)?.device;
  }

  #pushNote(win: Win, text: string): void {
    win.notes.push(clip(text, 500));
    const overflow = win.notes.length - MAX_WINDOW_NOTES;
    if (overflow > 0) {
      win.notes.splice(0, overflow);
      win.droppedNotes += overflow;
    }
  }

  /** Something the agent should hear with its next browser call (a download from a device window). */
  note(sessionId: string, text: string): void {
    const win = this.#wins.get(sessionId);
    if (win) this.#pushNote(win, text);
  }

  /**
   * The agent read the window's page (a snapshot, its text, a screenshot). A page in the owner's own browser holds
   * their signed-in accounts, so reading it marks the chat as holding private data (ADR 0033 decision 10).
   */
  pageRead(sessionId: string): void {
    if (this.#wins.get(sessionId)?.device !== undefined) this.#store.sessions.addTaint(sessionId, ["private"]);
  }

  takeNotes(sessionId: string): string[] {
    const win = this.#wins.get(sessionId);
    if (!win) return [];
    const notes = win.notes.splice(0);
    const dropped = win.droppedNotes;
    win.droppedNotes = 0;
    if (dropped > 0) notes.unshift(`${dropped} earlier page note${dropped === 1 ? "" : "s"} omitted.`);
    return notes;
  }

  /** Claims the one bounded transient-interstitial settle wait for a document generation of this window. */
  claimTransientSettle(sessionId: string, generation: number): boolean {
    const win = this.#wins.get(sessionId);
    if (!win || win.transientSettledGeneration === generation) return false;
    win.transientSettledGeneration = generation;
    return true;
  }

  // ---- on-demand inspection (network / console) ----------------------------------------------------------------------

  /**
   * Makes sure network or console capture is on for this window. Capture is off by default; the first call enables
   * the driver's ref-counted listeners and they stay on until the window closes. Returns whether this call started it.
   */
  async enableInspection(sessionId: string, kind: InspectionKind): Promise<{ started: boolean }> {
    if (!this.#wins.has(sessionId)) throw new BrowserError(this.noWindowMessage(sessionId));
    let state = this.#inspection.get(sessionId);
    if (!state) {
      state = {
        redactor: new SecretRedactor(),
        network: [],
        console: [],
        active: new Set(),
        starting: new Map(),
        release: new Map(),
      };
      this.#inspection.set(sessionId, state);
    }
    if (state.active.has(kind)) return { started: false };
    const existing = state.starting.get(kind);
    if (existing) {
      await existing;
      return { started: false };
    }
    const started = !state.release.has(kind);
    const owned = state;
    const pending = (async () => {
      const release = await this.driver.startInspection(sessionId, kind);
      if (this.#inspection.get(sessionId) !== owned || !this.#wins.has(sessionId)) {
        await release().catch(() => undefined);
        return;
      }
      owned.active.add(kind);
      owned.release.set(kind, release);
    })().finally(() => {
      owned.starting.delete(kind);
    });
    owned.starting.set(kind, pending);
    try {
      await pending;
    } catch (error) {
      if (this.#inspection.get(sessionId) === owned && owned.active.size === 0 && owned.starting.size === 0) {
        this.#inspection.delete(sessionId);
      }
      throw error;
    }
    return { started };
  }

  /** Redacted network entries captured for this window, in arrival order. Re-scrubbed with the latest secrets. */
  networkEntries(sessionId: string): NetworkEntry[] {
    const state = this.#inspection.get(sessionId);
    if (!state) return [];
    return state.network.map((entry) => redactNetworkEntry(state.redactor, entry));
  }

  /** Redacted console/log entries captured for this window, in arrival order. Re-scrubbed with the latest secrets. */
  consoleEntries(sessionId: string): ConsoleEntry[] {
    const state = this.#inspection.get(sessionId);
    if (!state) return [];
    return state.console.map((entry) => redactConsoleEntry(state.redactor, entry));
  }

  #disposeInspection(sessionId: string): void {
    const state = this.#inspection.get(sessionId);
    if (!state) return;
    this.#inspection.delete(sessionId);
    for (const release of state.release.values()) void release().catch(() => undefined);
  }

  // ---- activity and "in use" ------------------------------------------------------------------------------------------

  /** A browser call or input happened: the browser is in use, and (with a session) that window was used. */
  markActivity(sessionId?: string): void {
    const now = this.#clock.now();
    this.#lastActivity = now;
    if (sessionId !== undefined) {
      const win = this.#wins.get(sessionId);
      if (win) win.lastUsed = now;
    }
  }

  /**
   * Whether the egress proxy may let the browser's connections through: some window's session has a run going or
   * a takeover active, or a browser call or user input happened lately. Idle windows' background traffic is refused.
   */
  inUse(): boolean {
    // Only Rei's own browser goes through the proxy: device windows do not count.
    const own = [...this.#wins].filter(([, win]) => win.device === undefined).map(([id]) => id);
    if (own.length === 0) return false;
    if (this.#clock.now() - this.#lastActivity < this.config.activityMs) return true;
    for (const sessionId of own) {
      if (this.#takeovers.openFor(sessionId)?.status === "active") return true;
      if (this.#store.nonTerminalRuns(sessionId).some((r) => r.status === "running")) return true;
    }
    return false;
  }

  // ---- windows -------------------------------------------------------------------------------------------------------

  #evictable(sessionId: string): boolean {
    const win = this.#wins.get(sessionId);
    if (!win || win.inflight > 0) return false;
    if (this.#takeovers.openFor(sessionId)) return false;
    return !this.#store.nonTerminalRuns(sessionId).some((r) => r.status === "running");
  }

  async #closeWindow(sessionId: string, reason: string): Promise<void> {
    const win = this.#wins.get(sessionId);
    if (!win) return;
    if (win.timer) clearTimeout(win.timer);
    this.#wins.delete(sessionId);
    this.#control.delete(sessionId);
    this.#snapshots.delete(sessionId);
    this.#baselines.delete(sessionId);
    this.#store.setBrowser(sessionId, this.#takeovers.openFor(sessionId) ? this.#shown(win) : null);
    this.#failDownloadWaiters(sessionId, LOST.closed);
    this.#disposeInspection(sessionId);
    await this.driver
      .closeWindow(sessionId)
      .catch((error) =>
        this.#log.warn("browser.close_failed", { sessionId, error: error instanceof Error ? error.name : "error" }),
      );
    this.#log.debug("browser.window_closed", { sessionId, reason });
    if (reason === "idle") this.#lost.set(sessionId, this.#idleMessage());
    else if (reason === "switched") this.#lost.delete(sessionId);
    else if (reason === "evicted")
      this.#lost.set(
        sessionId,
        "The browser window was given to another session, so the page is gone. Open it again with browser_open.",
      );
    // An eviction is followed by the window it made room for, so the connection stays.
    if (reason !== "evicted") this.#releaseIfEmpty(win.device);
    this.#wake();
  }

  #idleMessage(): string {
    const minutes = Math.max(1, Math.round(this.config.idleMs / 60_000));
    const span =
      minutes % 60 === 0
        ? minutes === 60
          ? "an hour"
          : `${minutes / 60} hours`
        : minutes === 1
          ? "a minute"
          : `${minutes} minutes`;
    return `The browser window was closed after ${span} without use, so the page is gone. Open it again with browser_open.`;
  }

  /**
   * A window closed: once its browser has none left, let go of the browsers without a window (the driver decides per
   * browser), so the container can stop Chromium and a device's relay closes; stop sweeping once no window is left.
   */
  /** What the session shows of its window: the page, and the device's name when it is a device's browser. */
  #shown(win: Win): { url: string; title: string; device?: string } {
    const label =
      win.device === undefined ? undefined : this.deviceBrowsers().find((d) => d.deviceId === win.device)?.label;
    return {
      url: win.url,
      title: win.title,
      ...(win.device !== undefined ? { device: label ?? "a linked device" } : {}),
    };
  }

  #releaseIfEmpty(device: string | undefined): void {
    if (this.#wins.size === 0) this.#stopSweeper();
    for (const win of this.#wins.values()) if (win.device === device) return;
    void this.driver
      .release()
      .catch((error) =>
        this.#log.warn("browser.release_failed", { error: error instanceof Error ? error.name : "error" }),
      );
  }

  #startSweeper(): void {
    if (this.#sweeper || this.config.idleMs <= 0) return;
    this.#sweeper = setInterval(() => void this.sweep(), IDLE_CHECK_MS);
    (this.#sweeper as { unref?: () => void }).unref?.();
  }
  #stopSweeper(): void {
    if (this.#sweeper) clearInterval(this.#sweeper);
    this.#sweeper = undefined;
  }

  #busy(sessionId: string, win: Win): boolean {
    return (
      win.inflight > 0 ||
      this.#takeovers.openFor(sessionId) !== undefined ||
      this.#store.nonTerminalRuns(sessionId).some((r) => r.status === "running") ||
      this.watched?.(sessionId) === true
    );
  }

  /**
   * One cleanup check (every IDLE_CHECK_MS; public for tests): windows that are busy count as used now, and windows
   * unused for `idleMs` are closed, under the same lock as window creation and eviction.
   */
  async sweep(): Promise<void> {
    if (this.config.idleMs <= 0) return;
    const now = this.#clock.now();
    for (const [id, win] of this.#wins) if (this.#busy(id, win)) win.lastUsed = now;
    const due = [...this.#wins].filter(([, win]) => now - win.lastUsed >= this.config.idleMs).map(([id]) => id);
    for (const id of due) {
      await this.#serial(async () => {
        const win = this.#wins.get(id);
        if (!win || !this.#evictable(id)) return;
        if (this.watched?.(id) === true) return;
        if (this.#clock.now() - win.lastUsed < this.config.idleMs) return;
        await this.#closeWindow(id, "idle");
        this.#log.info("browser.window_idle_closed", { sessionId: id });
      });
    }
  }

  /**
   * The session's window, opened when it has none: under the cap, or in place of the least recently used window whose
   * session has no run going and no takeover open. When none can give way the call waits, then fails as busy.
   */
  /**
   * Makes sure the session has a window, in Rei's browser or on `device`. `lent` takes the tab the owner lent on that
   * device instead (closing the session's current window), and allows its site.
   */
  async acquire(sessionId: string, signal?: AbortSignal, device?: string, lent = false): Promise<void> {
    await this.waitForControl(sessionId, signal);
    const have = this.#wins.get(sessionId);
    this.markActivity(sessionId);
    if (have && have.device === device && !lent) {
      this.#touch(sessionId, have);
      return;
    }
    // The window is in the other browser (or a lent tab replaces it): it closes, and the page opens where it was asked
    // for.
    if (have) await this.#serial(() => this.#closeWindow(sessionId, "switched"));
    const cap = device === undefined ? this.config.maxWindows : this.config.maxDeviceWindows;
    const deadline = Date.now() + this.config.busyWaitMs;
    for (;;) {
      const made = await this.#serial(async () => {
        if (this.#wins.has(sessionId)) return true;
        const peers = [...this.#wins].filter(([, win]) => win.device === device).map(([id]) => id);
        if (peers.length >= cap) {
          const victim = peers.find((id) => id !== sessionId && this.#evictable(id));
          if (victim === undefined) return false;
          await this.#closeWindow(victim, "evicted");
          this.#log.info("browser.window_evicted", { sessionId: victim, for: sessionId });
        }
        const page = await this.driver.openWindow(sessionId, lent ? LENT_URL : undefined, device);
        const win: Win = {
          device,
          url: page.url,
          title: page.title,
          hosts: new Set(lent ? hostsOf(page.url) : []),
          inflight: 0,
          lastUsed: this.#clock.now(),
          lastEmit: Number.NEGATIVE_INFINITY,
          timer: undefined,
          notes: [],
          droppedNotes: 0,
          transientSettledGeneration: undefined,
          geolocationOrigin: null,
        };
        this.#wins.set(sessionId, win);
        this.#lost.delete(sessionId);
        this.#startSweeper();
        this.driver.setDialogMode(sessionId, "auto");
        this.driver.setNavigationGuard(sessionId, (url) => this.#allowNavigation(sessionId, url));
        this.#log.debug("browser.window_opened", { sessionId, windows: this.#wins.size });
        return true;
      });
      if (made) return;
      if (signal?.aborted) throw new BrowserError("The call was cancelled.");
      if (Date.now() >= deadline)
        throw new BrowserError(
          device === undefined
            ? `The browser is busy (${this.config.maxWindows} chats are using it); try again later.`
            : `The browser on that device is busy (${cap} chats are using it); try again later.`,
        );
      await this.#sleepOrWake(Math.min(this.config.busyPollMs, Math.max(1, deadline - Date.now())), signal);
    }
  }

  #touch(sessionId: string, win: Win): void {
    this.#wins.delete(sessionId);
    this.#wins.set(sessionId, win);
  }

  /** Window creation and eviction one at a time, so two calls cannot both take the last slot. */
  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#lock.then(fn, fn);
    this.#lock = next.catch(() => undefined);
    return next;
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.#serial(() => this.#closeWindow(sessionId, "session_deleted"));
    this.#store.setBrowser(sessionId, null);
    this.#lost.delete(sessionId);
  }

  // ---- waiting -------------------------------------------------------------------------------------------------------

  #wake(): void {
    for (const resolve of [...this.#waiters]) resolve();
  }
  /** Something a waiting call cares about changed (a takeover ended, a window closed). */
  wake(): void {
    this.#wake();
  }
  #sleepOrWake(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.#waiters.delete(done);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.#waiters.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  /**
   * While you are in control of the session's window a browser call waits here (up to 15 minutes). A call made during a
   * takeover never gets this far: it parks on the takeover signal, holding nothing. This waits out a takeover that began
   * after the call passed that gate.
   */
  async waitForControl(sessionId: string, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + this.config.takeoverWaitMs;
    while (this.#takeovers.openFor(sessionId)?.status === "active" || this.#control.has(sessionId)) {
      if (signal?.aborted) throw new BrowserError("The call was cancelled.");
      if (Date.now() >= deadline)
        throw new BrowserError(
          "The user is still in control of the browser. Wait for them to finish, or tell them you are waiting.",
        );
      await this.#sleepOrWake(Math.min(1_000, deadline - Date.now()), signal);
    }
  }

  /** Runs one driver operation on the session's existing window. */
  async run<T>(sessionId: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    await this.waitForControl(sessionId, signal);
    const win = this.#wins.get(sessionId);
    if (!win) throw new BrowserError(this.noWindowMessage(sessionId));
    this.markActivity(sessionId);
    this.#touch(sessionId, win);
    win.inflight++;
    try {
      return await fn();
    } finally {
      win.inflight--;
      void this.syncPage(sessionId);
    }
  }

  async runWithRef<T>(
    sessionId: string,
    signal: AbortSignal | undefined,
    ref: string,
    step: (ref: string) => Promise<T>,
  ): Promise<{ result: T; replacement?: SnapshotTarget & { ref: string; pageUrl: string } }> {
    return this.run(sessionId, signal, async () => {
      const before = this.baseline(sessionId);
      try {
        return { result: await step(ref) };
      } catch (error) {
        if (!(error instanceof BrowserActionError) || error.failure.reason !== "stale" || !before) throw error;
        const target = uniqueSnapshotTarget(before, ref);
        if (!target) throw error;
        const after = await this.driver.snapshot(sessionId).catch(() => undefined);
        if (!after || after.generation !== before.generation) throw error;
        const replacement = replacementRef(after, target, ref);
        if (!replacement) throw error;
        if (signal?.aborted) throw new BrowserError("The call was cancelled.");
        const result = await step(replacement);
        this.setBaseline(sessionId, after);
        return { result, replacement: { ...target, ref: replacement, pageUrl: error.pageUrl } };
      }
    });
  }

  /** Reads the window's page and pushes it to the session at once. */
  async syncPage(sessionId: string): Promise<PageInfo | undefined> {
    const win = this.#wins.get(sessionId);
    if (!win) return undefined;
    try {
      const page = await this.driver.pageInfo(sessionId);
      if (this.#wins.get(sessionId) !== win) return undefined;
      this.#pageAt(sessionId, win, page);
      this.#pushPage(sessionId, win, true);
      return page;
    } catch {
      return undefined;
    }
  }

  // ---- what a page may open, and what the agent has read --------------------------------------------------------------

  allowHost(sessionId: string, host: string): void {
    this.#wins.get(sessionId)?.hosts.add(host.toLowerCase());
  }

  /** Whether a browser_download(url) capture may fetch this URL in the session (private sessions stay on allowed hosts). */
  allowsCapture(sessionId: string, url: URL): boolean {
    return this.#allowNavigation(sessionId, url);
  }

  /** A private session's navigations stay inside the sites it opened with browser_open or was granted; others go anywhere. */
  #allowNavigation(sessionId: string, url: URL): boolean {
    if (url.protocol !== "http:" && url.protocol !== "https:") return true;
    const row = this.#store.sessions.getSessionRow(sessionId);
    if (!row) return false;
    if (!(JSON.parse(row.taint) as TaintLabel[]).includes("private")) return true;
    const host = url.hostname.toLowerCase();
    const win = this.#wins.get(sessionId);
    if (win && [...win.hosts].some((h) => bareHost(h) === bareHost(host))) return true;
    return (
      this.#approvals.findGrant({
        connector: BROWSER_CONNECTOR,
        operation: BROWSER_OPEN,
        destination: host,
        sessionId,
        agentId: row.agent_id,
      }) !== undefined
    );
  }

  /** The rendered text of the latest look, its view and filters, for paging. */
  setSnapshot(sessionId: string, view: SnapshotView, text: string, filterKey = ""): void {
    this.#snapshots.set(sessionId, { view, text, filterKey });
    if (this.#snapshots.size > 20) this.#snapshots.delete(this.#snapshots.keys().next().value!);
  }
  cachedSnapshot(sessionId: string): { view: SnapshotView; text: string; filterKey: string } | undefined {
    return this.#snapshots.get(sessionId);
  }
  setBaseline(sessionId: string, baseline: BrowserSnapshot): void {
    this.#baselines.set(sessionId, baseline);
    if (this.#baselines.size > 20) this.#baselines.delete(this.#baselines.keys().next().value!);
  }
  baseline(sessionId: string): BrowserSnapshot | undefined {
    return this.#baselines.get(sessionId);
  }

  // ---- takeover -------------------------------------------------------------------------------------------------------

  /** You are in control (true) or not (false): dialogs go to you and the private-session guard stands down. */
  setControl(sessionId: string, control: boolean): void {
    if (!this.#wins.has(sessionId)) return;
    if (control) {
      this.#control.add(sessionId);
      // Never record user traffic while they are in control (sign-in, OTP, checkout); the next inspection call
      // after the takeover re-enables it.
      this.#disposeInspection(sessionId);
    } else {
      this.#control.delete(sessionId);
    }
    this.driver.setDialogMode(sessionId, control ? "ask" : "auto");
    this.driver.setNavigationGuard(sessionId, control ? null : (url) => this.#allowNavigation(sessionId, url));
    if (control) {
      const open = this.#takeovers.openFor(sessionId);
      const session = this.#store.sessions.getSessionRow(sessionId);
      const agent = session ? this.#store.agents.getAgent(session.agent_id)?.name : undefined;
      this.driver.setTakeover?.(sessionId, {
        active: true,
        ...(open?.reason ? { reason: open.reason } : {}),
        ...(agent ? { agent } : {}),
      });
    } else {
      this.driver.setTakeover?.(sessionId, { active: false });
    }
    this.#snapshots.delete(sessionId); // the page may look different when the agent next looks
  }

  /** Opens a window for a pending takeover whose window is gone, at the page it was on. */
  async reopen(sessionId: string, url: string | null, device?: string): Promise<void> {
    await this.acquire(sessionId, undefined, device);
    if (url && /^https?:/i.test(url)) {
      const host = new URL(url).hostname;
      this.allowHost(sessionId, host);
      await this.driver.goto(sessionId, url).catch(() => undefined);
    }
    await this.syncPage(sessionId);
  }
}
