// The browser driver on Chromium's DevTools protocol, through playwright-core. One connection to the one browser
// container; each session's window is a top-level window made with Target.createTarget (one Page per window, never
// minimized, a keeper window so the browser never quits). Nothing here decides policy: it does what the service asks,
// bounded by guards so a hung page cannot hold a tool call forever.
import { randomBytes } from "node:crypto";
import dns from "node:dns/promises";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  type Browser,
  type BrowserContext,
  type CDPSession,
  chromium,
  type Dialog,
  type Download,
  type ElementHandle,
  errors,
  type FileChooser,
  type Frame,
  type Page,
  type Request,
  type Response,
} from "playwright-core";
import type {
  ActionFailure,
  BrowserDriver,
  BrowserGeolocation,
  BrowserScroll,
  BrowserSnapshot,
  BrowserUploadFile,
  BrowserUploadTarget,
  BrowserWait,
  CapturedDownload,
  ConsoleEntry,
  DialogKind,
  DriverEvent,
  ElementInfo,
  HtmlPreviewOptions,
  HtmlPreviewResult,
  InspectionKind,
  NetworkEntry,
  PageInfo,
  PointerInput,
  ScreenshotLabel,
  SelectOption,
  SlowTyping,
  Viewport,
} from "../browser/driver.ts";
import { BrowserActionError, SLOW_TYPE_LIMIT } from "../browser/driver.ts";
import { type HumanPoint, humanClickDelay, humanPointerPath, humanTypingDelays } from "../browser/human-input.ts";
import { InputMapper } from "../browser/input.ts";
import { nativeSnapshotRefs, snapshotRef } from "../browser/snapshot-view.ts";
import { LENT_URL } from "../browser/tab-source.ts";
import { classifyError, type Logger, tolerate } from "../util/log.ts";
import {
  DOWNLOAD_BINDING_PREFIX,
  DOWNLOAD_HINT_TTL_MS,
  type DownloadHint,
  type DownloadInterceptConfig,
  downloadLimitError,
  downloadNameFromUrl,
  filenameFromDisposition,
  installDownloadIntercept,
  isAttachmentDisposition,
  isDownloadableContentType,
  isDownloadableResponseStatus,
  PageDownloadReceiver,
  readPausedResponse,
  sanitizeDownloadName,
} from "./browser-download-intercept.ts";
import {
  CdpNetworkCapture,
  consoleFromException,
  consoleFromLog,
  consoleFromRuntime,
  NETWORK_ENABLE_PARAMS,
} from "./browser-inspection.ts";
import { installOpenFilePicker, type OpenPickerWindow } from "./browser-open-picker.ts";
import {
  ACTION_MS,
  BACKOFF_MS,
  CAPTURE_DOWNLOAD,
  coveringElement,
  DEFAULT_DOWNLOAD_LIMIT,
  DESCRIBE,
  DOCUMENT_SETTLE_MS,
  DOM_QUIET,
  DOM_QUIET_MS,
  DOWNLOAD_STARTED,
  fetchInterceptPatterns,
  first,
  isAgentDownload,
  isFetchResponsePause,
  isNoContent,
  isSubframeRequest,
  labelsOf,
  NAV_MS,
  NAV_START_MS,
  NET_QUIET_EVENT,
  OVERLAY,
  SELECT_STATE,
  SET_SELECT,
  SETTLE_LOAD_MS,
  sleep,
  textPresentExpression,
  UNOVERLAY,
  urlMatcher,
  within,
} from "./browser-page-scripts.ts";
import { BrowserRefs } from "./browser-refs.ts";
import { installSaveFilePicker } from "./browser-save-picker.ts";

export {
  fetchInterceptPatterns,
  isAgentDownload,
  isFetchResponsePause,
  isSubframeRequest,
  labelsOf,
} from "./browser-page-scripts.ts";

export interface CdpDriverOptions {
  /**
   * `http://browser:9223`: the DevTools HTTP endpoint (the hostname is resolved here; Chromium refuses other Host
   * headers). A `ws://` endpoint, such as a device CDP relay's, is used as given; a function gives one per connection
   * (a relay serves one connection).
   */
  endpoint: string | (() => Promise<string>);
  /**
   * The owner's browser on a linked device (ADR 0033): no keeper window and no download behavior (the relay's browser
   * has only the tabs it opened), and downloads are left to the device, which sends them itself.
   */
  device?: boolean;
  /** Device mode: why the device closed a target's tab, told to the agent with the closed window. */
  closedReason?: (targetId: string) => string | undefined;
  /** Device browser: whether the owner enabled human-paced pointer and typing (checked per action). */
  humanInput?: () => boolean;
  log: Logger;
  /** The size every window is given (the container's screen). */
  window?: { width: number; height: number };
  /**
   * Shared directory for container downloads (`REI_BROWSER_DOWNLOAD_DIR`, mounted into both the control plane and the
   * browser container). Absent: a per-driver temp directory, shared by all of its windows.
   */
  downloadDir?: string;
  /** No browser call waits longer than this (default 30 s). */
  guardMs?: number;
  /** How often a window's url and title are looked at (default 1.5 s). */
  pollMs?: number;
}

interface Win {
  key: string;
  page: Page;
  cdp: CDPSession;
  refs: BrowserRefs;
  targetId: string;
  windowId: number;
  /** True for a linked device's browser window. */
  device: boolean;
  /** Last pointer position in CSS pixels (for human-paced movement). */
  pointer: HumanPoint;
  /** Document settle state (net.quiet + DOM quiet before the first snapshot of a new document). */
  docGeneration: number;
  docSettled: boolean;
  expectNetQuiet: boolean;
  netQuietSeen: boolean;
  onNetQuiet: Set<() => void>;
  mapper: InputMapper;
  dialogMode: "auto" | "ask";
  dialog: Dialog | undefined;
  /** Called when a dialog starts waiting for the user: a pending input event is blocked behind it, not lost. */
  onDialog: Set<() => void>;
  /** Actions waiting for a navigation settle wake when Path C intercepts the navigation as a download. */
  onInterceptedDownload: Set<() => void>;
  onFileChooser?: (chooser: FileChooser) => boolean;
  guard: ((url: URL) => boolean) | null;
  /** Fetch.enable patterns key currently applied for this window ("" when disabled). */
  fetchKey: string;
  /** Top-level frame ID for `key`, so `#onPaused` guards only main-frame navigations and leaves embedded iframes alone. */
  mainFrameId: string | undefined;
  /** Random per-window page download binding and its nonce. */
  downloadBinding: string;
  downloadNonce: string;
  /** Receives chunked downloads delivered from the page through the binding. */
  downloadsFromPage: PageDownloadReceiver;
  /** Recent Path B CORS-fallback hints for Path C response matching. */
  downloadHints: DownloadHint[];
  /** Origin for which this window holds a ref-counted geolocation permission grant. */
  geoOrigin?: string | null;
  /** When Path C last intercepted a response, for the goto() ERR_ABORTED message. */
  lastInterceptedDownloadAt?: number;
  screencast:
    | {
        onFrame: (jpeg: Uint8Array) => void;
        viewport: Viewport | undefined;
        timer: NodeJS.Timeout | undefined;
        frames: number;
        cdp: CDPSession;
        detachFrame: () => void;
      }
    | undefined;
  /** Popups opened during human takeover (e.g. OAuth flows), newest on top. */
  popups: { page: Page; cdp: CDPSession }[];
  url: string;
  title: string;
  /** We are closing it: its close event is not news. */
  closing: boolean;
  /** Last agent action (click, typing, navigation) for allowing a resulting download. */
  lastAgentActionAt: number;
  /** Explicit browser_download armed this window for a short window. */
  downloadArmedAt?: number;
  /** CDP identifier for the takeover script that disables the save-picker hook on new documents. */
  savePickerScriptId?: string;
  /** On-demand network/console inspection state (listeners + refs). Empty until a tool enables it. */
  inspection: {
    network?: InspectionState;
    console?: InspectionState;
  };
}

interface InspectionState {
  refs: number;
  starting?: Promise<void>;
  detach: (() => void)[];
  capture?: CdpNetworkCapture;
}

type CdpEventSource = {
  on(event: string, listener: (params: unknown) => void): void;
  off?(event: string, listener: (params: unknown) => void): void;
  removeListener?(event: string, listener: (params: unknown) => void): void;
};

function listenCdp(cdp: CDPSession, method: string, listener: (params: unknown) => void): () => void {
  const source = cdp as unknown as CdpEventSource;
  source.on(method, listener);
  return () => {
    if (source.off) source.off(method, listener);
    else source.removeListener?.(method, listener);
  };
}

const DOWNLOAD_ENTRY_TTL_MS = 5 * 60_000;

interface CdpDownloadState {
  guid: string;
  url: string;
  suggestedFilename: string;
  totalBytes: number;
  state: string;
  claimed: boolean;
  at: number;
  done: Promise<string>;
  finish: (state: string) => void;
}

interface FetchPausedEvent {
  requestId: string;
  frameId?: string;
  request: { url: string; method?: string };
  responseStatusCode?: number;
  responseHeaders?: { name: string; value: string }[];
  responseErrorReason?: string;
}

/** The page-side functions as real function objects (Playwright serializes them; a string would be an expression, not a call). */
const describeFn = new Function(`return ${DESCRIBE}`)() as (el: Node) => ElementInfo | null;
const describeTypingFn = new Function(`return (node) => {
  const doc = node.ownerDocument;
  let active = doc.hasFocus() ? doc.activeElement : null;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  const describe = ${DESCRIBE};
  return { target: describe(node), focused: describe(active) };
}`)() as (el: Node) => { target: ElementInfo | null; focused: ElementInfo | null };

const ACTION_REASONS = [
  [/^element is not visible$/i, "hidden"],
  [/^(?:element|option being selected) is (?:not enabled|disabled)$/i, "disabled"],
  [/^element is not editable$/i, "read-only"],
  [/^element is not stable$/i, "moving"],
  [/^element is outside of the viewport$/i, "off-screen"],
  [/^element (?:(?:was|is) detached from|is not attached to) the DOM\b/i, "stale"],
] as const;

function actionFailure(error: unknown): ActionFailure | undefined {
  const message = error instanceof Error ? error.message : String(error);
  for (const line of stripVTControlCharacters(message).split("\n").reverse()) {
    const detail = line.trim().replace(/^(?:\d+ × )?-\s*/, "");
    const blockedBy = /^(.+) intercepts pointer events$/.exec(detail)?.[1];
    if (blockedBy) return { reason: "covered", coveringElement: coveringElement(blockedBy) };
    if (detail === "did not find some options") return { reason: "options-not-found", labels: [] };
    const reason = ACTION_REASONS.find(([pattern]) => pattern.test(detail))?.[1];
    if (reason) return { reason };
  }
  const headline = first(error);
  if (/Element is not an <input>, <textarea>(?:, <select>)? or \[contenteditable\]/i.test(headline))
    return { reason: "not-fillable" };
  if (/Not a checkbox or radio button/i.test(headline)) return { reason: "not-checkable" };
  if (/Cannot uncheck radio button/i.test(headline)) return { reason: "radio-uncheck" };
  if (
    /not found|resolved to 0|no node|Unable to adopt|element (?:(?:was|is) detached from|is not attached to) the DOM/i.test(
      headline,
    )
  )
    return { reason: "stale" };
  return undefined;
}

export class CdpBrowserDriver implements BrowserDriver {
  readonly #opts: Required<Pick<CdpDriverOptions, "guardMs" | "pollMs">> & CdpDriverOptions;
  /** Logs a step that may fail without harm at debug level, then carries on (`tolerate` in util/log.ts). */
  readonly #tolerated: (error: unknown) => undefined;
  readonly #listeners = new Set<(event: DriverEvent) => void>();
  readonly #wins = new Map<string, Win>();
  #browser: Browser | undefined;
  #context: BrowserContext | undefined;
  #bcdp: CDPSession | undefined;
  #keeper: Page | undefined;
  #downloadLimit: (() => number) | undefined;
  /** Shared directory where every container window's downloads are written (allowAndName, by guid). */
  #downloadDir: string | undefined;
  /** Whether #downloadDir is a fallback temp directory this driver created and removes on close. */
  #ownDownloadDir = false;
  /** Browser-level CDP download events (guid → url, progress), shared across all windows. */
  readonly #downloads = new Map<string, CdpDownloadState>();
  /** Ref-counted per-origin geolocation permissions granted for active container windows. */
  readonly #geoOriginCounts = new Map<string, number>();
  #connecting: Promise<void> | undefined;
  #activePreviews = 0;
  /** Window creation is one at a time (parallel Target.createTarget calls confuse the page matching). */
  #chain: Promise<unknown> = Promise.resolve();
  #poll: NodeJS.Timeout | undefined;
  #stopped = false;
  /** Set while `release` drops the connection on purpose, so `#lost` does not report it as a loss. */
  #releasing = false;

  constructor(opts: CdpDriverOptions) {
    this.#opts = { guardMs: 30_000, pollMs: 1_500, ...opts };
    this.#tolerated = tolerate(this.#opts.log, "browser.step_tolerated", { driver: "playwright" });
  }

  onEvent(listener: (event: DriverEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  #emit(event: DriverEvent): void {
    for (const l of this.#listeners) {
      try {
        l(event);
      } catch (error) {
        this.#opts.log.warn("browser.listener_failed", classifyError(error));
      }
    }
  }

  // ---- connection ------------------------------------------------------------------------------------------------

  async #endpoint(): Promise<string> {
    if (typeof this.#opts.endpoint === "function") return this.#opts.endpoint();
    const url = new URL(this.#opts.endpoint);
    // A WebSocket endpoint (a device relay's, whose path is its secret) is used as given.
    if (url.protocol === "ws:" || url.protocol === "wss:") return url.href;
    if (!net.isIP(url.hostname) && url.hostname !== "localhost") {
      const { address } = await dns.lookup(url.hostname, { family: 4 });
      url.hostname = address;
    }
    return url.origin;
  }

  #ensure(): Promise<void> {
    if (this.#stopped) return Promise.reject(new Error("The browser is shutting down."));
    if (this.#browser?.isConnected()) return Promise.resolve();
    this.#connecting ??= this.#connect().finally(() => {
      this.#connecting = undefined;
    });
    return this.#connecting;
  }

  async #connect(): Promise<void> {
    let lastError: unknown;
    for (const wait of [0, ...BACKOFF_MS]) {
      if (wait) await sleep(wait);
      try {
        const browser = await chromium.connectOverCDP(await this.#endpoint(), { timeout: 10_000 });
        const context = browser.contexts()[0];
        if (!context) throw new Error("the browser has no default context");
        const bcdp = await browser.newBrowserCDPSession();
        browser.on("disconnected", () => this.#lost(browser));
        this.#browser = browser;
        this.#context = context;
        this.#bcdp = bcdp;
        this.#downloads.clear();
        bcdp.on("Browser.downloadWillBegin", (event: { guid?: string; url?: string; suggestedFilename?: string }) =>
          this.#noteDownloadStart(event),
        );
        bcdp.on("Browser.downloadProgress", (event: { guid?: string; totalBytes?: number; state?: string }) =>
          this.#noteDownloadProgress(event),
        );
        await context.addInitScript(installOpenFilePicker);
        await context.addInitScript(installDownloadIntercept);
        await context.addInitScript(installSaveFilePicker);
        if (!this.#opts.device) await this.#setupDownloads(bcdp);
        await this.#adopt(context, bcdp);
        this.#startPolling();
        this.#opts.log.info("browser.connected", {});
        return;
      } catch (error) {
        lastError = error;
        this.#browser?.close().catch(this.#tolerated);
        this.#browser = undefined;
      }
    }
    throw new Error(`The browser is not reachable (${first(lastError)}).`);
  }

  /** Creates the shared download directory and configures Chrome once for every window (allowAndName isolates by guid). */
  async #setupDownloads(bcdp: CDPSession): Promise<void> {
    if (!this.#downloadDir) {
      const configured = this.#opts.downloadDir?.trim();
      this.#ownDownloadDir = !configured;
      this.#downloadDir =
        configured || join(tmpdir(), `rei-browser-downloads-${process.pid}-${randomBytes(6).toString("hex")}`);
    }
    mkdirSync(this.#downloadDir, { recursive: true, mode: 0o700 });
    chmodSync(this.#downloadDir, 0o700);
    await bcdp.send("Browser.setDownloadBehavior", {
      behavior: "allowAndName",
      downloadPath: this.#downloadDir,
      eventsEnabled: true,
    });
  }

  #noteDownloadStart(event: { guid?: string; url?: string; suggestedFilename?: string }): void {
    if (!event.guid || !event.url || this.#downloads.has(event.guid)) return;
    const now = Date.now();
    for (const entry of [...this.#downloads.values()])
      if (!entry.claimed && now - entry.at > DOWNLOAD_ENTRY_TTL_MS) this.#giveUpDownload(entry);
    let finish!: (state: string) => void;
    const done = new Promise<string>((resolve) => {
      finish = resolve;
    });
    this.#downloads.set(event.guid, {
      guid: event.guid,
      url: event.url,
      suggestedFilename: event.suggestedFilename ?? "",
      totalBytes: 0,
      state: "inProgress",
      claimed: false,
      at: now,
      done,
      finish,
    });
  }

  #noteDownloadProgress(event: { guid?: string; totalBytes?: number; state?: string }): void {
    if (!event.guid) return;
    const entry = this.#downloads.get(event.guid);
    if (!entry) return;
    entry.at = Date.now();
    if (typeof event.totalBytes === "number") entry.totalBytes = event.totalBytes;
    if (event.state) entry.state = event.state;
    if (event.state === "completed" || event.state === "canceled") entry.finish(event.state);
  }

  /** A download no window asked about that went quiet: Chromium stops it too, and its file goes. */
  #giveUpDownload(entry: CdpDownloadState): void {
    entry.finish("canceled");
    this.#downloads.delete(entry.guid);
    void (async () => {
      if (entry.state === "inProgress")
        await this.#bcdp?.send("Browser.cancelDownload", { guid: entry.guid }).catch(this.#tolerated);
      if (this.#downloadDir) rmSync(join(this.#downloadDir, entry.guid), { force: true });
    })().catch(this.#tolerated);
  }

  #finishDownloads(state: string): void {
    for (const entry of this.#downloads.values()) entry.finish(state);
    this.#downloads.clear();
  }

  /** Windows that were open before this connection are not ours: close them all but one, which stays so the browser never quits. */
  async #adopt(context: BrowserContext, bcdp: CDPSession): Promise<void> {
    if (this.#opts.device) return;
    const pages = await this.#profilePages(context, bcdp);
    this.#keeper = pages[0];
    for (const page of pages.slice(1)) await page.close().catch(this.#tolerated);
    if (!this.#keeper) {
      const { targetId } = (await bcdp.send("Target.createTarget", { url: "about:blank", newWindow: true })) as {
        targetId: string;
      };
      const page = await this.#pageFor(context, targetId, []);
      this.#keeper = page?.page;
    }
  }

  /** The browser went away (restart, crash, network): every window is gone. */
  #lost(browser: Browser): void {
    if (this.#browser !== browser) return;
    this.#browser = this.#context = this.#bcdp = this.#keeper = undefined;
    if (this.#poll) clearInterval(this.#poll);
    this.#poll = undefined;
    const keys = [...this.#wins.keys()];
    for (const win of this.#wins.values()) {
      win.geoOrigin = null;
      win.popups = [];
      this.#stopScreencast(win);
      void this.#dropInspection(win, false);
      win.downloadsFromPage.clear();
      win.downloadHints = [];
    }
    this.#wins.clear();
    this.#geoOriginCounts.clear();
    this.#finishDownloads("canceled");
    if (this.#releasing) {
      this.#opts.log.info("browser.released", {});
      return;
    }
    this.#opts.log.warn("browser.disconnected", { windows: keys.length });
    for (const key of keys) this.#emit({ type: "closed", key, reason: "restarted" });
  }

  /**
   * The profile's own pages. Playwright files pages of contexts it did not make (a render's disposable context, ADR
   * 0017) under the default context, so those are told apart by their browser context and left alone.
   */
  async #profilePages(context: BrowserContext, bcdp: CDPSession): Promise<Page[]> {
    const listed = (await bcdp.send("Target.getBrowserContexts").catch(this.#tolerated)) as
      | { browserContextIds?: string[] }
      | undefined;
    const others = new Set(listed?.browserContextIds ?? []);
    if (others.size === 0) return context.pages();
    const pages: Page[] = [];
    for (const page of context.pages()) {
      const cdp = await context.newCDPSession(page).catch(this.#tolerated);
      const info = (await cdp?.send("Target.getTargetInfo").catch(this.#tolerated)) as
        | { targetInfo: { browserContextId?: string } }
        | undefined;
      await cdp?.detach().catch(this.#tolerated);
      if (!others.has(info?.targetInfo.browserContextId ?? "")) pages.push(page);
    }
    return pages;
  }

  async #pageFor(
    context: BrowserContext,
    targetId: string,
    seen: Page[],
  ): Promise<{ page: Page; cdp: CDPSession } | undefined> {
    const deadline = Date.now() + 15_000;
    const tried = new Set<Page>();
    while (Date.now() < deadline) {
      for (const page of new Set([...seen, ...context.pages()])) {
        if (tried.has(page)) continue;
        const cdp = await context.newCDPSession(page).catch(this.#tolerated);
        if (!cdp) continue;
        const info = (await cdp.send("Target.getTargetInfo").catch(this.#tolerated)) as
          | { targetInfo: { targetId: string } }
          | undefined;
        if (info?.targetInfo.targetId === targetId) return { page, cdp };
        tried.add(page);
        await cdp.detach().catch(this.#tolerated);
      }
      await sleep(100);
    }
    return undefined;
  }

  #startPolling(): void {
    this.#poll ??= setInterval(() => {
      for (const win of this.#wins.values()) void this.#look(win);
    }, this.#opts.pollMs);
    this.#poll.unref?.();
  }

  /** Reports a changed url or title (a title changes without any navigation). */
  async #look(win: Win): Promise<void> {
    if (win.closing || win.page.isClosed()) return;
    try {
      const title = await Promise.race([win.page.title(), sleep(2_000).then(() => win.title)]);
      const url = win.page.url();
      if (url !== win.url || title !== win.title) {
        win.url = url;
        win.title = title;
        this.#emit({ type: "page", key: win.key, url, title });
      }
    } catch {
      // closed under us: its close event reports it
    }
  }

  // ---- guards ------------------------------------------------------------------------------------------------------

  /** Runs `fn` for at most the guard time; a call that hangs leaves its promise dangling and the caller gets an error. */
  async #guard<T>(what: string, fn: () => Promise<T>, ms = this.#opts.guardMs, onTimeout?: () => void): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const p = fn();
    p.catch(() => undefined);
    try {
      return await Promise.race([
        p,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            onTimeout?.();
            reject(
              new Error(`The browser did not answer (${what}). Try again, or open the page again with browser_open.`),
            );
          }, ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** A short, model-fit message for a failed page action. */
  #fail(what: string, error: unknown): Error {
    const text = first(error);
    if (
      /Timeout \d+ms exceeded|waiting for/i.test(
        (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "",
      )
    ) {
      return new Error(
        `Could not ${what}: the element was not found or not usable. The page may have changed; call browser_snapshot for fresh refs.`,
      );
    }
    return new Error(`Could not ${what}: ${text}`);
  }

  #win(key: string): Win {
    const win = this.#wins.get(key);
    if (!win || win.closing || win.page.isClosed()) throw new Error("No page is open. Call browser_open first.");
    return win;
  }

  #acted(win: Win): void {
    win.lastAgentActionAt = Date.now();
  }

  /** Device tabs get focus emulation only around actions that depend on focus; containers keep it enabled. */
  async #withFocus<T>(win: Win, fn: () => Promise<T>): Promise<T> {
    if (!win.device) return fn();
    await win.cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(this.#tolerated);
    try {
      return await fn();
    } finally {
      await win.cdp.send("Emulation.setFocusEmulationEnabled", { enabled: false }).catch(this.#tolerated);
    }
  }

  #humanInput(win: Win): boolean {
    return win.device && this.#opts.humanInput?.() === true;
  }

  #action<T>(
    win: Win,
    what: string,
    ref: string,
    act: (el: ElementHandle<Node>, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const deadline = Date.now() + this.#opts.guardMs;
    const controller = new AbortController();
    return this.#guard(
      what,
      async () => {
        const el = await win.refs.target(ref);
        const url = win.page.url();
        try {
          if (Date.now() >= deadline) throw new Error("The browser took too long to find the element.");
          this.#acted(win);
          return await this.#withFocus(win, () => act(el, controller.signal));
        } catch (error) {
          if (error instanceof BrowserActionError) throw error;
          const failure = actionFailure(error);
          if (!failure) throw error;
          if (failure.reason === "options-not-found") {
            failure.labels = await el
              .evaluate((node) =>
                Array.from((node as HTMLSelectElement).options)
                  .slice(0, 20)
                  .map((option) => option.label.replace(/\s+/g, " ").trim().slice(0, 120)),
              )
              .catch(() => []);
          }
          throw new BrowserActionError(failure, url);
        } finally {
          await el.dispose().catch(this.#tolerated);
        }
      },
      this.#opts.guardMs,
      () => controller.abort(),
    ).catch((error: unknown) => {
      throw error instanceof BrowserActionError ? error : this.#fail(what, error);
    });
  }

  // ---- windows -----------------------------------------------------------------------------------------------------

  /** The window key whose page is this target. */
  keyOfTarget(targetId: string): string | undefined {
    for (const win of this.#wins.values()) if (win.targetId === targetId) return win.key;
    return undefined;
  }

  hasWindow(key: string): boolean {
    const win = this.#wins.get(key);
    return !!win && !win.closing && !win.page.isClosed();
  }

  openWindow(key: string, url?: string): Promise<PageInfo> {
    // Nobody waits for an attempt that took too long: a window it still opens would have no owner, so it is closed.
    let gaveUp = false;
    const stillWanted = () => {
      if (gaveUp) throw new Error("the browser took too long to open it");
    };
    const run = async (): Promise<PageInfo> => {
      await this.#ensure();
      stillWanted();
      if (this.#wins.has(key)) await this.closeWindow(key);
      const context = this.#context!;
      const bcdp = this.#bcdp!;
      const seen: Page[] = [];
      const onPage = (p: Page) => seen.push(p);
      context.on("page", onPage);
      let targetId: string | undefined;
      let opened: Win | undefined;
      try {
        // A device's lent tab is taken as it is: no new tab, no navigation.
        const lent = this.#opts.device === true && url === LENT_URL;
        ({ targetId } = (await bcdp.send("Target.createTarget", {
          url: lent ? LENT_URL : "about:blank",
          newWindow: true,
        })) as { targetId: string });
        const found = await this.#pageFor(context, targetId, seen);
        if (!found) throw new Error("the window never appeared");
        stillWanted();
        const win = await this.#setup(key, found.page, found.cdp, targetId);
        stillWanted();
        opened = win;
        this.#wins.set(key, win);
        if (url && !lent) await this.goto(key, url);
        stillWanted();
        return { url: win.page.url(), title: await win.page.title().catch(() => "") };
      } catch (error) {
        if (targetId) await bcdp.send("Target.closeTarget", { targetId }).catch(this.#tolerated);
        // A later attempt may hold the key by now.
        if (opened && this.#wins.get(key) === opened) this.#wins.delete(key);
        if (gaveUp) void this.release(); // the last window, if no other is open: Chromium may stop
        throw new Error(`Could not open a browser window: ${first(error)}`);
      } finally {
        context.off("page", onPage);
      }
    };
    const open = () =>
      this.#guard("open window", run, this.#opts.guardMs, () => {
        gaveUp = true;
      });
    const p = this.#chain.then(open, open);
    this.#chain = p.catch(() => undefined);
    return p;
  }

  async #setup(key: string, page: Page, cdp: CDPSession, targetId: string): Promise<Win> {
    const size = this.#opts.window ?? { width: 1280, height: 900 };
    const bcdp = this.#bcdp!;
    const { windowId } = (await bcdp.send("Browser.getWindowForTarget", { targetId })) as { windowId: number };
    await bcdp
      .send("Browser.setWindowBounds", {
        windowId,
        bounds: { left: 0, top: 0, width: size.width, height: size.height, windowState: "normal" },
      })
      .catch(this.#tolerated);
    const device = this.#opts.device === true;
    // Container pages believe they are focused and visible even when another window is on top. On the owner's own
    // Chrome, focus emulation is enabled only around focus-dependent actions instead of held for the whole tab.
    if (!device) await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(this.#tolerated);
    page.setDefaultTimeout(ACTION_MS);
    page.setDefaultNavigationTimeout(NAV_MS);
    const refs = new BrowserRefs(page, cdp);
    await cdp.send("Page.enable");
    await cdp.send("Page.setLifecycleEventsEnabled", { enabled: true });
    const frameTree = (await cdp.send("Page.getFrameTree").catch(this.#tolerated)) as
      | { frameTree?: { frame?: { id?: string } } }
      | undefined;
    let win!: Win;
    const downloadsFromPage = new PageDownloadReceiver({
      canStart: () => this.#pageDownloadCanStart(win),
      canContinue: () => win.dialogMode === "auto" && this.#wins.get(win.key) === win && !win.closing,
      limit: () => this.#downloadLimit?.() ?? DEFAULT_DOWNLOAD_LIMIT,
      started: (name, totalBytes) => this.#emit({ type: "download.started", key: win.key, name, totalBytes }),
      completed: (download) => {
        win.lastInterceptedDownloadAt = Date.now();
        this.#emit({
          type: "download",
          key: win.key,
          download: {
            name: download.name,
            size: download.size,
            mediaType: download.mediaType,
            path: "",
            state: "complete",
          },
          file: download.file,
        });
      },
      failed: (name, size, error) =>
        this.#emit({
          type: "download",
          key: win.key,
          download: {
            name,
            size,
            mediaType: "application/octet-stream",
            path: "",
            state: "interrupted",
            error,
          },
        }),
      hinted: (hint) => this.#noteDownloadHint(win, hint),
    });
    win = {
      key,
      page,
      cdp,
      refs,
      targetId,
      windowId,
      device,
      pointer: { x: Math.round(size.width / 2), y: Math.round(size.height / 2) },
      docGeneration: 1,
      docSettled: false,
      expectNetQuiet: false,
      netQuietSeen: false,
      onNetQuiet: new Set(),
      mapper: new InputMapper(),
      dialogMode: "auto",
      dialog: undefined,
      onDialog: new Set(),
      onInterceptedDownload: new Set(),
      guard: null,
      fetchKey: "",
      mainFrameId: frameTree?.frameTree?.frame?.id ?? targetId,
      downloadBinding: `${DOWNLOAD_BINDING_PREFIX}${randomBytes(8).toString("hex")}`,
      downloadNonce: randomBytes(16).toString("hex"),
      downloadsFromPage,
      downloadHints: [],
      screencast: undefined,
      popups: [],
      url: page.url(),
      title: "",
      closing: false,
      lastAgentActionAt: 0,
      inspection: {},
    };
    await cdp.send("Runtime.enable").catch(this.#tolerated);
    await cdp
      .send("Runtime.addBinding", { name: win.downloadBinding })
      .catch((error) => this.#opts.log.warn("browser.download_binding_failed", classifyError(error)));
    cdp.on("Runtime.bindingCalled", (event: { name?: string; payload?: string }) => {
      if (event.name === win.downloadBinding && typeof event.payload === "string")
        win.downloadsFromPage.message(event.payload, win.downloadNonce);
    });
    const config = this.#pageDownloadConfig(win);
    await cdp
      .send("Page.addScriptToEvaluateOnNewDocument", {
        source: `window.__reiDownloadConfig = ${JSON.stringify(config)};`,
      })
      .catch(this.#tolerated);
    // A lent tab is already on its document (addInitScript only runs on later loads): install the hooks now.
    await within(
      page
        .evaluate((next) => {
          (window as unknown as { __reiDownloadConfig?: unknown }).__reiDownloadConfig = next;
        }, config)
        .catch(this.#tolerated),
      2_000,
    );
    await within(page.evaluate(installDownloadIntercept).catch(this.#tolerated), 2_000);
    await within(page.evaluate(installSaveFilePicker).catch(this.#tolerated), 2_000);

    // A browser that dies closes its pages just before the connection drops. Wait a beat so that case is told apart:
    // #lost reports it as "restarted" (a waiting takeover survives that), and a window you closed is "closed".
    page.on("close", () => {
      if (win.closing || this.#wins.get(key) !== win) return;
      setTimeout(() => {
        if (win.closing || this.#wins.get(key) !== win) return;
        this.#wins.delete(key);
        win.popups = [];
        this.#wakeNetQuiet(win);
        this.#stopScreencast(win);
        void this.#dropInspection(win, false);
        void this.#releaseGeoOrigin(win);
        win.downloadsFromPage.clear();
        win.downloadHints = [];
        const detail = this.#opts.closedReason?.(targetId);
        this.#emit({ type: "closed", key, reason: "closed", ...(detail ? { detail } : {}) });
      }, 300);
    });
    page.on("crash", () => {
      if (this.#wins.get(key) !== win) return;
      this.#wins.delete(key);
      win.closing = true;
      win.popups = [];
      this.#wakeNetQuiet(win);
      this.#stopScreencast(win);
      void this.#dropInspection(win, false);
      void this.#releaseGeoOrigin(win);
      win.downloadsFromPage.clear();
      win.downloadHints = [];
      void this.#bcdp?.send("Target.closeTarget", { targetId }).catch(this.#tolerated);
      this.#emit({ type: "closed", key, reason: "crashed" });
    });
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) void this.#look(win);
    });
    page.on("load", () => void this.#look(win));
    page.on("dialog", (dialog) => void this.#onDialog(win, dialog));
    page.on("popup", (popup) => void this.#onPopup(win, popup));
    page.on("filechooser", (chooser) => {
      if (win.onFileChooser?.(chooser)) return;
      this.#emit({
        type: "note",
        key,
        text: "The page asked for a file. Use browser_upload with the file input or upload button ref.",
      });
      void chooser.element().dispose().catch(this.#tolerated);
    });
    page.on("download", (download) => {
      if (this.#opts.device) return;
      // The link turned out to be a file: the page stays, so a click that waits for a new one is done.
      this.#wakeInterceptedDownloads(win);
      if (win.dialogMode !== "ask" && !isAgentDownload(win.lastAgentActionAt, win.downloadArmedAt, Date.now())) {
        void download.cancel().catch(this.#tolerated);
        this.#emit({
          type: "note",
          key,
          text: `The page tried to download a file (${download.suggestedFilename().slice(0, 100)}); downloads are not allowed.`,
        });
        return;
      }
      void this.#onDownload(win, download);
    });
    cdp.on("Page.frameNavigated", (event: { frame?: { id?: string; parentId?: string } }) => {
      if (!event.frame?.id || event.frame.parentId) return;
      win.mainFrameId = event.frame.id;
      win.docGeneration++;
      win.docSettled = false;
      win.expectNetQuiet = win.device;
      win.netQuietSeen = false;
      this.#wakeNetQuiet(win);
    });
    (cdp as unknown as { on(event: string, listener: (payload?: unknown) => void): void }).on(NET_QUIET_EVENT, () => {
      win.netQuietSeen = true;
      this.#wakeNetQuiet(win);
    });
    cdp.on(
      "Fetch.requestPaused",
      (e: FetchPausedEvent) =>
        void this.#onPaused(win, e).catch((error) => this.#opts.log.warn("browser.fetch_failed", classifyError(error))),
    );
    await this.#updateFetch(win);
    return win;
  }

  async #releaseGeoOrigin(win: Win): Promise<void> {
    const prev = win.geoOrigin;
    if (!prev) return;
    win.geoOrigin = null;
    const next = (this.#geoOriginCounts.get(prev) ?? 1) - 1;
    if (next <= 0) {
      this.#geoOriginCounts.delete(prev);
      await this.#bcdp
        ?.send("Browser.setPermission", {
          permission: { name: "geolocation" },
          setting: "prompt",
          origin: prev,
        })
        .catch(this.#tolerated);
    } else {
      this.#geoOriginCounts.set(prev, next);
    }
  }

  async setGeolocation(key: string, location: BrowserGeolocation | null, origin?: string): Promise<void> {
    const win = this.#wins.get(key);
    if (!win || win.closing) return;
    if (win.geoOrigin && win.geoOrigin !== (location ? (origin ?? null) : null)) {
      await this.#releaseGeoOrigin(win);
    }
    if (location === null) {
      await win.cdp.send("Emulation.clearGeolocationOverride").catch(this.#tolerated);
      return;
    }
    await win.cdp.send("Emulation.setGeolocationOverride", {
      latitude: location.latitude,
      longitude: location.longitude,
      accuracy: location.accuracyMeters ?? 50,
    });
    if (origin && !win.device && win.geoOrigin !== origin) {
      const count = this.#geoOriginCounts.get(origin) ?? 0;
      if (count === 0) {
        if (!this.#bcdp) return;
        await this.#bcdp.send("Browser.setPermission", {
          permission: { name: "geolocation" },
          setting: "granted",
          origin,
        });
      }
      this.#geoOriginCounts.set(origin, count + 1);
      win.geoOrigin = origin;
    }
  }

  async closeWindow(key: string): Promise<void> {
    const win = this.#wins.get(key);
    if (!win) return;
    win.closing = true;
    this.#wins.delete(key);
    this.#closePopups(win, false);
    this.#wakeNetQuiet(win);
    this.#stopScreencast(win);
    await this.#dropInspection(win, true);
    await this.#releaseGeoOrigin(win);
    await win.cdp.send("Emulation.clearGeolocationOverride").catch(this.#tolerated);
    win.downloadsFromPage.clear();
    win.downloadHints = [];
    if (win.dialog) await win.dialog.dismiss().catch(this.#tolerated);
    await this.#guard("close window", async () => {
      await this.#bcdp?.send("Target.closeTarget", { targetId: win.targetId }).catch(this.#tolerated);
    }).catch(this.#tolerated);
  }

  #pageDownloadConfig(win: Win): DownloadInterceptConfig {
    return {
      binding: win.downloadBinding,
      nonce: win.downloadNonce,
      maxBytes: this.#downloadLimit?.() ?? DEFAULT_DOWNLOAD_LIMIT,
    };
  }

  /** Page-delivered downloads need the dialog in auto mode, a live window, and a recent agent action / browser_download. */
  #pageDownloadCanStart(win: Win): boolean {
    return (
      win.dialogMode === "auto" &&
      this.#wins.get(win.key) === win &&
      !win.closing &&
      isAgentDownload(win.lastAgentActionAt, win.downloadArmedAt, Date.now())
    );
  }

  #noteDownloadHint(win: Win, hint: DownloadHint): void {
    const now = Date.now();
    win.downloadHints = win.downloadHints.filter((item) => now - item.at < DOWNLOAD_HINT_TTL_MS);
    win.downloadHints.push({ ...hint, at: now });
    if (win.downloadHints.length > 10) win.downloadHints.splice(0, win.downloadHints.length - 10);
  }

  #findDownloadHint(win: Win, url: string): DownloadHint | undefined {
    const now = Date.now();
    win.downloadHints = win.downloadHints.filter((item) => now - item.at < DOWNLOAD_HINT_TTL_MS);
    const withoutHash = (value: string): string => value.split("#")[0] ?? value;
    return win.downloadHints.find((hint) => hint.url === url || withoutHash(hint.url) === withoutHash(url));
  }

  #removeDownloadHint(win: Win, hint: DownloadHint): void {
    win.downloadHints = win.downloadHints.filter((item) => item !== hint);
  }

  #wakeInterceptedDownloads(win: Win): void {
    for (const wake of win.onInterceptedDownload) wake();
  }

  #wakeNetQuiet(win: Win): void {
    for (const wake of win.onNetQuiet) wake();
    win.onNetQuiet.clear();
  }

  async #continueResponse(win: Win, requestId: string): Promise<void> {
    try {
      await win.cdp.send("Fetch.continueResponse", { requestId });
    } catch {
      await win.cdp.send("Fetch.continueRequest", { requestId }).catch(this.#tolerated);
    }
  }

  async #onPausedResponse(win: Win, e: FetchPausedEvent): Promise<void> {
    const headers = new Map<string, string>();
    for (const header of e.responseHeaders ?? []) headers.set(header.name.toLowerCase(), header.value);
    if (e.responseErrorReason !== undefined) {
      const hint = this.#findDownloadHint(win, e.request.url);
      if (hint) this.#removeDownloadHint(win, hint);
      await this.#continueResponse(win, e.requestId);
      return;
    }
    const status = e.responseStatusCode;
    if (typeof status === "number" && status >= 300 && status < 400) {
      const location = headers.get("location");
      const hint = this.#findDownloadHint(win, e.request.url);
      if (location && hint) {
        try {
          const next = new URL(location, e.request.url).href;
          if (/^https?:/i.test(next)) {
            hint.url = next;
            hint.at = Date.now();
          }
        } catch {
          // keep the original hint
        }
      }
      await this.#continueResponse(win, e.requestId);
      return;
    }
    const disposition = headers.get("content-disposition") ?? "";
    const contentType = headers.get("content-type") ?? "";
    const hint = this.#findDownloadHint(win, e.request.url);
    const matched =
      isAttachmentDisposition(disposition) || isDownloadableContentType(contentType) || hint !== undefined;
    if (!matched || !this.#pageDownloadCanStart(win)) {
      if (hint) this.#removeDownloadHint(win, hint);
      await this.#continueResponse(win, e.requestId);
      return;
    }
    if (hint) this.#removeDownloadHint(win, hint);
    const name = sanitizeDownloadName(
      filenameFromDisposition(disposition) || hint?.name || downloadNameFromUrl(e.request.url) || "download",
    );
    const mediaType = contentType.split(";")[0]?.trim().toLowerCase() || "application/octet-stream";
    if (!isDownloadableResponseStatus(status)) {
      await win.cdp
        .send("Fetch.failRequest", { requestId: e.requestId, errorReason: "Aborted" })
        .catch(this.#tolerated);
      this.#wakeInterceptedDownloads(win);
      this.#emit({ type: "download.started", key: win.key, name, totalBytes: 0 });
      this.#emit({
        type: "download",
        key: win.key,
        download: {
          name,
          size: 0,
          mediaType,
          path: "",
          state: "interrupted",
          error: `HTTP ${status ?? "error"}`,
        },
      });
      return;
    }
    const declared = Number(headers.get("content-length"));
    const totalBytes = Number.isFinite(declared) && declared > 0 ? Math.floor(declared) : 0;
    this.#emit({ type: "download.started", key: win.key, name, totalBytes });
    win.lastInterceptedDownloadAt = Date.now();
    const limit = this.#downloadLimit?.() ?? DEFAULT_DOWNLOAD_LIMIT;
    const cdp = win.cdp as unknown as { send(method: string, params?: Record<string, unknown>): Promise<unknown> };
    const captured = await readPausedResponse(
      { send: (method, params) => cdp.send(method, params) },
      e.requestId,
      limit,
    );
    if (!captured.ok) {
      if ("limit" in captured) {
        await win.cdp
          .send("Fetch.failRequest", { requestId: e.requestId, errorReason: "Aborted" })
          .catch(this.#tolerated);
        this.#wakeInterceptedDownloads(win);
        this.#emit({
          type: "download",
          key: win.key,
          download: {
            name,
            size: captured.size,
            mediaType,
            path: "",
            state: "interrupted",
            error: downloadLimitError(captured.limit),
          },
        });
      } else if ("failure" in captured) {
        await win.cdp
          .send("Fetch.failRequest", { requestId: e.requestId, errorReason: "Aborted" })
          .catch(this.#tolerated);
        this.#wakeInterceptedDownloads(win);
        this.#emit({
          type: "download",
          key: win.key,
          download: {
            name,
            size: captured.size,
            mediaType,
            path: "",
            state: "interrupted",
            error: captured.failure,
          },
        });
      } else {
        await this.#continueResponse(win, e.requestId);
      }
      return;
    }
    await win.cdp.send("Fetch.failRequest", { requestId: e.requestId, errorReason: "Aborted" }).catch(this.#tolerated);
    this.#wakeInterceptedDownloads(win);
    this.#emit({
      type: "download",
      key: win.key,
      download: {
        name,
        size: captured.bytes.length,
        mediaType,
        path: "",
        state: "complete",
      },
      file: captured.bytes,
    });
  }

  /** Matches Playwright's download event to the browser-level CDP download event (url + suggested filename). */
  async #matchCdpDownload(download: Download): Promise<CdpDownloadState | undefined> {
    const url = download.url();
    const suggested = download.suggestedFilename();
    for (let attempt = 0; attempt < 50; attempt++) {
      const match = [...this.#downloads.values()].find(
        (entry) =>
          !entry.claimed &&
          entry.url === url &&
          (entry.suggestedFilename === "" || entry.suggestedFilename === suggested),
      );
      if (match) {
        match.claimed = true;
        return match;
      }
      await sleep(10);
    }
    return undefined;
  }

  /** Completed container download: read the temp file (within the limit), emit it, then always delete the temp file. */
  async #onDownload(win: Win, download: Download): Promise<void> {
    const name = (download.suggestedFilename() || "download").slice(0, 240);
    const cdp = await this.#matchCdpDownload(download);
    this.#emit({
      type: "download.started",
      key: win.key,
      name,
      totalBytes: cdp?.totalBytes ?? 0,
    });
    let file: Uint8Array | undefined;
    let error: string | undefined;
    let path = "";
    let size = 0;
    let temp: string | undefined;
    try {
      if (!cdp || !this.#downloadDir) {
        error = "The download could not be tracked.";
      } else {
        const state = await cdp.done;
        temp = join(this.#downloadDir, cdp.guid);
        this.#downloads.delete(cdp.guid);
        if (state !== "completed") {
          error = state === "canceled" ? "The download was canceled." : `The download ended ${state}.`;
        } else if (!existsSync(temp)) {
          error = "The download did not produce a file.";
        } else {
          path = temp;
          size = statSync(temp).size;
          const limit = this.#downloadLimit?.() ?? DEFAULT_DOWNLOAD_LIMIT;
          if (size > limit) {
            error = `The file is larger than the ${Math.max(1, Math.round(limit / (1024 * 1024)))} MiB download limit.`;
          } else {
            file = new Uint8Array(readFileSync(temp)) as Uint8Array<ArrayBuffer>;
          }
        }
      }
    } catch (caught) {
      error = error ?? first(caught);
    } finally {
      if (temp) rmSync(temp, { force: true });
    }
    const state = error ? "interrupted" : "complete";
    this.#emit({
      type: "download",
      key: win.key,
      download: {
        name,
        size,
        mediaType: "application/octet-stream",
        path,
        state,
        ...(error ? { error } : {}),
      },
      ...(file ? { file } : {}),
    });
  }

  async pageInfo(key: string): Promise<PageInfo> {
    const win = this.#win(key);
    return {
      url: win.page.url(),
      title: await this.#guard("read title", () => win.page.title()).catch(() => win.title),
    };
  }

  async viewport(key: string): Promise<Viewport> {
    const win = this.#win(key);
    const { page } = this.#activeTarget(win);
    const [width, height] = await this.#guard(
      "read size",
      () => page.evaluate("[window.innerWidth, window.innerHeight]") as Promise<[number, number]>,
    );
    return { width, height };
  }

  // ---- dialogs and popups --------------------------------------------------------------------------------------------

  #activeTarget(win: Win): { page: Page; cdp: CDPSession } {
    return win.popups.at(-1) ?? { page: win.page, cdp: win.cdp };
  }

  async #onDialog(win: Win, dialog: Dialog): Promise<void> {
    const kind = dialog.type() as DialogKind;
    const message = dialog.message();
    if (win.dialogMode === "auto") {
      const accepted = kind === "alert" || kind === "beforeunload";
      await (accepted ? dialog.accept() : dialog.dismiss()).catch(this.#tolerated);
      this.#emit({ type: "dialog", key: win.key, kind, message, defaultPrompt: null, handled: true, accepted });
      return;
    }
    win.dialog = dialog;
    for (const wake of win.onDialog) wake();
    this.#emit({
      type: "dialog",
      key: win.key,
      kind,
      message,
      defaultPrompt: kind === "prompt" ? dialog.defaultValue() : null,
      handled: false,
      accepted: false,
    });
  }

  armDownload(key: string): void {
    const win = this.#wins.get(key);
    if (!win) return;
    const now = Date.now();
    win.downloadArmedAt = now;
    win.lastAgentActionAt = now;
  }

  setDownloadLimitBytes(limit: () => number): void {
    this.#downloadLimit = limit;
    const maxBytes = limit();
    for (const win of this.#wins.values()) {
      void win.page
        .evaluate((next) => {
          const config = (window as unknown as { __reiDownloadConfig?: { maxBytes?: number } }).__reiDownloadConfig;
          if (config) config.maxBytes = next;
        }, maxBytes)
        .catch(this.#tolerated);
      void win.cdp
        .send("Page.addScriptToEvaluateOnNewDocument", {
          source: `if (window.__reiDownloadConfig) window.__reiDownloadConfig.maxBytes = ${maxBytes};`,
        })
        .catch(this.#tolerated);
    }
  }

  async captureDownload(key: string, url: string): Promise<CapturedDownload> {
    const win = this.#win(key);
    const maxBytes = this.#downloadLimit?.() ?? DEFAULT_DOWNLOAD_LIMIT;
    const result = (await this.#guard("capture download", () =>
      win.page.evaluate(`(${CAPTURE_DOWNLOAD})(${JSON.stringify({ url, maxBytes })})`),
    )) as { ok: boolean; error?: string; name?: string; mediaType?: string; base64?: string };
    if (!result.ok) throw new Error(result.error ?? "The page could not fetch that address.");
    const bytes = new Uint8Array(Buffer.from(result.base64 ?? "", "base64")) as Uint8Array<ArrayBuffer>;
    return {
      name: result.name || "download",
      mediaType: result.mediaType || "",
      bytes,
      url,
    };
  }

  #setSavePickerActive(win: Win, active: boolean): void {
    void win.page
      .evaluate((on) => {
        (window as { __reiSaveFilePickerActive?: boolean }).__reiSaveFilePickerActive = on;
      }, active)
      .catch(this.#tolerated);
    if (active) {
      if (!win.savePickerScriptId) return;
      const identifier = win.savePickerScriptId;
      win.savePickerScriptId = undefined;
      void win.cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }).catch(this.#tolerated);
      return;
    }
    if (win.savePickerScriptId) return;
    void win.cdp
      .send("Page.addScriptToEvaluateOnNewDocument", {
        source: "window.__reiSaveFilePickerActive = false;",
      })
      .then((result) => {
        const identifier = (result as { identifier?: string } | undefined)?.identifier;
        if (identifier) win.savePickerScriptId = identifier;
      })
      .catch(this.#tolerated);
  }

  setDialogMode(key: string, mode: "auto" | "ask"): void {
    const win = this.#wins.get(key);
    if (!win) return;
    win.dialogMode = mode;
    this.#setSavePickerActive(win, mode === "auto");
    if (mode === "ask")
      win.downloadsFromPage.abortActive("The download stopped because the user took over the browser.");
    void this.#updateFetch(win);
    // Leaving a takeover with a dialog or popup still open: answer/close them cleanly.
    if (mode === "auto") {
      this.#closePopups(win, true);
      if (win.dialog) {
        const dialog = win.dialog;
        win.dialog = undefined;
        void (dialog.type() === "alert" || dialog.type() === "beforeunload" ? dialog.accept() : dialog.dismiss()).catch(
          this.#tolerated,
        );
      }
    }
  }

  async handleDialog(key: string, accept: boolean, text?: string): Promise<void> {
    const win = this.#win(key);
    const dialog = win.dialog;
    if (!dialog) return;
    win.dialog = undefined;
    await this.#guard("answer dialog", () => (accept ? dialog.accept(text) : dialog.dismiss())).catch(this.#tolerated);
  }

  #closePopups(win: Win, notifyLive: boolean): void {
    const popups = win.popups.splice(0);
    if (popups.length === 0) return;
    for (const entry of popups) {
      void entry.cdp.detach().catch(this.#tolerated);
      void entry.page.close().catch(this.#tolerated);
    }
    if (notifyLive && !win.closing && this.#wins.get(win.key) === win) {
      void this.#switchScreencast(win);
    }
  }

  async #emitTargetState(win: Win, page: Page): Promise<void> {
    if (win.closing || this.#wins.get(win.key) !== win || page.isClosed()) return;
    const url = page.url();
    const title = await page.title().catch(() => "");
    this.#emit({ type: "page", key: win.key, url, title });
    const size = (await page.evaluate("[window.innerWidth, window.innerHeight]").catch(() => null)) as
      | [number, number]
      | null;
    if (size) this.#emit({ type: "viewport", key: win.key, width: size[0], height: size[1] });
  }

  async #onPopup(win: Win, popup: Page): Promise<void> {
    if (
      win.dialogMode === "ask" &&
      !win.closing &&
      this.#wins.get(win.key) === win &&
      win.popups.length < 5 &&
      this.#context
    ) {
      let cdp: CDPSession | undefined;
      try {
        cdp = await this.#context.newCDPSession(popup);
      } catch {
        // Popup may have closed immediately (e.g. silent SSO probe).
        return;
      }
      if (popup.isClosed() || win.dialogMode !== "ask" || win.closing || this.#wins.get(win.key) !== win) {
        await cdp.detach().catch(this.#tolerated);
        if (win.dialogMode !== "ask") await popup.close().catch(this.#tolerated);
        return;
      }
      const entry = { page: popup, cdp };
      win.popups.push(entry);
      const notifyPopupPage = () => {
        if (win.popups.at(-1) !== entry || popup.isClosed()) return;
        void popup
          .title()
          .catch(() => "")
          .then((title) => {
            if (win.popups.at(-1) === entry && !popup.isClosed())
              this.#emit({ type: "page", key: win.key, url: popup.url(), title });
          });
      };
      popup.on("dialog", (dialog) => void this.#onDialog(win, dialog));
      popup.on("popup", (child) => void this.#onPopup(win, child));
      popup.on("framenavigated", (frame) => {
        if (frame === popup.mainFrame()) notifyPopupPage();
      });
      popup.on("load", notifyPopupPage);
      popup.on("close", () => {
        const idx = win.popups.indexOf(entry);
        if (idx === -1) return;
        win.popups.splice(idx, 1);
        void cdp?.detach().catch(this.#tolerated);
        if (!win.closing && this.#wins.get(win.key) === win) void this.#switchScreencast(win);
      });
      await this.#switchScreencast(win);
      return;
    }
    await sleep(250);
    const url = popup.url();
    await popup.close().catch(this.#tolerated);
    this.#emit({ type: "popup", key: win.key, url: url === "about:blank" ? "" : url });
  }

  // ---- navigation guard ------------------------------------------------------------------------------------------------

  setNavigationGuard(key: string, allow: ((url: URL) => boolean) | null): void {
    const win = this.#wins.get(key);
    if (!win) return;
    win.guard = allow;
    void this.#updateFetch(win);
  }

  /**
   * Fetch interception for Document traffic only: Request stage for the private-session navigation guard, plus on device
   * tabs (while not in takeover) the Response stage so Path C can capture attachment/binary downloads before Chrome's
   * DownloadManager sees them, even when the guard is off for a non-private session.
   */
  #fetchPatterns(win: Win): { resourceType: "Document"; requestStage: "Request" | "Response" }[] {
    return fetchInterceptPatterns({
      guard: win.guard !== null,
      device: this.#opts.device === true,
      dialogMode: win.dialogMode,
    });
  }

  #updateFetch(win: Win): Promise<void> {
    const patterns = this.#fetchPatterns(win);
    const key = patterns.length > 0 ? JSON.stringify(patterns) : "";
    if (key === win.fetchKey) return Promise.resolve();
    win.fetchKey = key;
    const call = patterns.length > 0 ? win.cdp.send("Fetch.enable", { patterns }) : win.cdp.send("Fetch.disable");
    return call.then(
      () => undefined,
      (error: unknown) => {
        if (win.fetchKey === key) win.fetchKey = "";
        this.#opts.log.warn("browser.guard_failed", classifyError(error));
      },
    );
  }

  async #onPaused(win: Win, e: FetchPausedEvent): Promise<void> {
    if (isFetchResponsePause(e)) {
      await this.#onPausedResponse(win, e);
      return;
    }
    if (isSubframeRequest(e.frameId, win.mainFrameId)) {
      await win.cdp.send("Fetch.continueRequest", { requestId: e.requestId }).catch(this.#tolerated);
      return;
    }
    let allowed = true;
    let host = "";
    try {
      const url = new URL(e.request.url);
      host = url.hostname;
      allowed = win.guard ? win.guard(url) : true;
    } catch {
      allowed = false;
    }
    try {
      if (allowed) await win.cdp.send("Fetch.continueRequest", { requestId: e.requestId });
      else {
        await win.cdp.send("Fetch.failRequest", { requestId: e.requestId, errorReason: "BlockedByClient" });
        this.#emit({ type: "blocked", key: win.key, host });
      }
    } catch {
      // the request ended by itself
    }
  }

  // ---- what the agent does ----------------------------------------------------------------------------------------------

  async #afterPaint(win: Win): Promise<void> {
    await within(
      win.page.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
      ),
      NAV_START_MS,
    ).catch(this.#tolerated);
  }

  /** Watch before the action so we see even a navigation that Playwright waits for during the action. */
  async #settle<T>(win: Win, action: () => Promise<T>): Promise<T> {
    const tree = await within(win.cdp.send("Page.getFrameTree"), NAV_START_MS).catch(this.#tolerated);
    if (!tree) return action();
    const { id, loaderId } = tree.frameTree.frame;
    const started = Promise.withResolvers<"page" | "same">();
    const content = Promise.withResolvers<void>();
    const load = Promise.withResolvers<void>();
    const intercepted = Promise.withResolvers<void>();
    let nextLoader: string | undefined;
    const onStart = (event: { frameId: string; loaderId: string; navigationType: string }) => {
      if (event.frameId !== id || /sameDocument/i.test(event.navigationType)) return;
      nextLoader = event.loaderId;
      started.resolve("page");
    };
    let mainFrameId = id;
    const onCommit = (event: { frame: { id: string; parentId?: string; loaderId: string } }) => {
      if (event.frame.parentId || event.frame.loaderId === loaderId) return;
      mainFrameId = event.frame.id;
      nextLoader = event.frame.loaderId;
      started.resolve("page");
    };
    const onSame = (event: { frameId: string }) => {
      if (event.frameId === mainFrameId) started.resolve("same");
    };
    const onLifecycle = (event: { frameId: string; loaderId: string; name: string }) => {
      if (event.frameId !== mainFrameId || event.loaderId !== nextLoader) return;
      if (event.name === "DOMContentLoaded" || event.name === "load") content.resolve();
      if (event.name === "load") load.resolve();
    };
    const onIntercept = () => intercepted.resolve();
    win.cdp.on("Page.frameStartedNavigating", onStart);
    win.cdp.on("Page.frameNavigated", onCommit);
    win.cdp.on("Page.navigatedWithinDocument", onSame);
    win.cdp.on("Page.lifecycleEvent", onLifecycle);
    // An answer without content leaves the window where it is.
    const mainFrameOf = (request: Request): boolean => {
      try {
        return request.isNavigationRequest() && request.frame() === win.page.mainFrame();
      } catch {
        return false; // a navigation whose frame is gone
      }
    };
    const onResponse = (response: Response) => {
      if (isNoContent(response.status()) && mainFrameOf(response.request())) onIntercept();
    };
    win.page.on("response", onResponse);
    win.onInterceptedDownload.add(onIntercept);
    try {
      const result = await action();
      const navigation = await within(started.promise, NAV_START_MS);
      if (navigation === "page") {
        const stoppedByDownload = await Promise.race([
          within(content.promise, NAV_MS).then(() => false),
          intercepted.promise.then(() => true),
        ]);
        if (!stoppedByDownload) await within(load.promise, SETTLE_LOAD_MS);
      } else if (navigation === "same") {
        await this.#afterPaint(win);
      }
      return result;
    } finally {
      win.cdp.off("Page.frameStartedNavigating", onStart);
      win.cdp.off("Page.frameNavigated", onCommit);
      win.cdp.off("Page.navigatedWithinDocument", onSame);
      win.cdp.off("Page.lifecycleEvent", onLifecycle);
      win.page.off("response", onResponse);
      win.onInterceptedDownload.delete(onIntercept);
    }
  }

  async goto(key: string, url: string): Promise<PageInfo> {
    const win = this.#win(key);
    this.#acted(win);
    try {
      const go = () =>
        this.#guard(
          "navigate",
          () => win.page.goto(url, { waitUntil: "domcontentloaded", timeout: NAV_MS }),
          NAV_MS + 5_000,
        );
      // A refused navigation's error page can commit just as the next one starts; once more settles it.
      await go().catch(async (error: unknown) => {
        if (!/interrupted by another navigation/i.test(first(error))) throw error;
        await sleep(300);
        await go();
      });
      await win.page.waitForLoadState("load", { timeout: 5_000 }).catch(this.#tolerated);
    } catch (error) {
      const text = first(error);
      if (
        /ERR_ABORTED/i.test(text) &&
        win.lastInterceptedDownloadAt !== undefined &&
        Date.now() - win.lastInterceptedDownloadAt < 15_000
      ) {
        throw new Error(DOWNLOAD_STARTED);
      }
      if (/Download is starting/i.test(text))
        throw new Error(
          "That address started a file download. Use browser_wait with download=true to get it from the Library, or browser_download with its url.",
        );
      if (/ERR_BLOCKED_BY_CLIENT/.test(text)) throw new Error("That navigation was blocked.");
      if (/Timeout/i.test(text)) {
        // A slow page is still a page: report what is there.
      } else throw new Error(`Could not load ${url.slice(0, 200)}: ${text}`);
    }
    const info = { url: win.page.url(), title: await win.page.title().catch(() => "") };
    win.url = info.url;
    win.title = info.title;
    return info;
  }

  /**
   * Before the first snapshot of a new document, pair net.quiet (device extension tabs) with a 120ms DOM-quiet check,
   * bounded to 1s total and disarmed after the document settles.
   */
  async #settleDocument(win: Win): Promise<void> {
    if (win.docSettled) return;
    const deadline = Date.now() + DOCUMENT_SETTLE_MS;
    for (;;) {
      if (win.docSettled) return;
      const generation = win.docGeneration;
      if (win.expectNetQuiet && !win.netQuietSeen) {
        const remaining = deadline - Date.now();
        const netWait = Math.max(0, remaining - DOM_QUIET_MS);
        if (netWait > 0) {
          await new Promise<void>((resolve) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              clearTimeout(timer);
              win.onNetQuiet.delete(finish);
              resolve();
            };
            const timer = setTimeout(finish, netWait);
            win.onNetQuiet.add(finish);
            if (win.netQuietSeen) finish();
          });
        }
      }
      const remaining = deadline - Date.now();
      if (remaining > 0) {
        await within(
          win.page.evaluate(`(${DOM_QUIET})(${JSON.stringify({ quietMs: DOM_QUIET_MS, maxMs: remaining })})`),
          remaining + 100,
        ).catch(this.#tolerated);
      }
      if (win.docGeneration === generation) {
        win.docSettled = true;
        return;
      }
      if (Date.now() >= deadline) return;
    }
  }

  async snapshot(key: string): Promise<BrowserSnapshot> {
    const win = this.#win(key);
    return this.#guard("snapshot", async () => {
      await this.#settleDocument(win);
      return win.refs.capture(async (bind) => {
        const raw = await win.page.ariaSnapshot({ mode: "ai", timeout: 20_000 });
        return { raw, ...(await bind(nativeSnapshotRefs(raw))) };
      });
    }).catch((e: unknown) => {
      throw this.#fail("read the page", e);
    });
  }

  async wait(key: string, condition: BrowserWait, timeoutMs: number): Promise<boolean> {
    const win = this.#win(key);
    return this.#guard(
      "wait for the page",
      async () => {
        if (condition.target === "ref") {
          return (await within(this.#waitRef(win, condition, timeoutMs), timeoutMs)) ?? false;
        }
        if (condition.target === "text") {
          return await this.#waitText(win, condition, timeoutMs);
        }
        try {
          const matches = urlMatcher(condition.value);
          await win.page.waitForURL((url) => matches(url.href), { waitUntil: "commit", timeout: timeoutMs });
        } catch (error) {
          if (error instanceof errors.TimeoutError) return false;
          throw error;
        }
        return true;
      },
      Math.max(this.#opts.guardMs, timeoutMs + 5_000),
    );
  }

  async #waitText(win: Win, condition: BrowserWait, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    const expression = textPresentExpression(condition.value);
    do {
      let present = false;
      let uncertain = false;
      for (const frame of win.page.frames()) {
        if (frame.isDetached()) continue;
        const left = deadline - Date.now();
        if (left <= 0) break;
        try {
          if (frame !== win.page.mainFrame()) {
            const el = await within(frame.frameElement(), Math.max(100, left));
            if (el) {
              try {
                const visible = await within(el.isVisible(), Math.max(100, deadline - Date.now()));
                if (!visible) continue;
              } finally {
                await el.dispose().catch(this.#tolerated);
              }
            }
          }
          const shown = await within(frame.evaluate<boolean>(expression), Math.max(100, deadline - Date.now()));
          if (shown) {
            present = true;
            break;
          }
        } catch {
          if (frame === win.page.mainFrame()) uncertain = true;
        }
      }
      if (!uncertain && present !== condition.gone) return true;
      const left = deadline - Date.now();
      if (left <= 0) return false;
      await sleep(Math.min(left, 75));
    } while (Date.now() < deadline);
    return false;
  }

  async #waitRef(win: Win, condition: BrowserWait, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    let seen = false;
    do {
      try {
        const el = await win.refs.target(condition.value);
        seen = true;
        try {
          const visible = await el.isVisible();
          if (condition.gone ? !visible : visible && (await el.isEnabled())) return true;
        } finally {
          await el.dispose().catch(this.#tolerated);
        }
      } catch (error) {
        if (!(error instanceof BrowserActionError)) throw error;
        if (error.failure.reason === "earlier-page" && seen && condition.gone) return true;
        if (error.failure.reason !== "stale") throw error;
        if (condition.gone) return true;
      }
      const left = deadline - Date.now();
      if (left <= 0) return false;
      await sleep(Math.min(left, 75));
    } while (Date.now() < deadline);
    return false;
  }

  /** Null: there is no such element. A browser that fails to answer rejects, and the caller then assumes the worst. */
  async describe(key: string, ref: string | null): Promise<ElementInfo | null> {
    const win = this.#win(key);
    if (ref === null)
      return this.#guard(
        "describe",
        () =>
          this.#activeTarget(win).page.evaluate(`(${DESCRIBE})(document.activeElement)`) as Promise<ElementInfo | null>,
        5_000,
      );
    return this.#guard(
      "describe",
      async () => {
        const el = await win.refs.target(ref).catch((error: unknown) => {
          if (error instanceof BrowserActionError && error.failure.reason === "stale") return null;
          throw error;
        });
        if (!el) return null;
        try {
          const info = await el.evaluate(describeFn);
          return info ? { ...info, frameUrl: (await el.ownerFrame())?.url() ?? null } : null;
        } finally {
          await el.dispose().catch(this.#tolerated);
        }
      },
      5_000,
    );
  }

  async #elementCenter(el: ElementHandle<Node>): Promise<HumanPoint> {
    const box = await el.boundingBox();
    if (!box || box.width <= 0 || box.height <= 0) throw new Error("The element has no visible box.");
    return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
  }

  #aborted(win: Win, signal: AbortSignal): boolean {
    return signal.aborted || win.closing || win.page.isClosed() || this.#wins.get(win.key) !== win;
  }

  #throwIfAborted(win: Win, signal: AbortSignal): void {
    if (this.#aborted(win, signal)) throw new Error("The action was cancelled.");
  }

  async #movePointerHuman(win: Win, target: HumanPoint, signal: AbortSignal): Promise<void> {
    const path = humanPointerPath(win.pointer, target);
    for (let i = 1; i < path.length; i++) {
      this.#throwIfAborted(win, signal);
      const point = path[i]!;
      await win.cdp.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: point.x,
        y: point.y,
        button: "none",
        buttons: 0,
        clickCount: 0,
      });
      if (i < path.length - 1) await sleep(8);
    }
    this.#throwIfAborted(win, signal);
    win.pointer = target;
  }

  async #clickHuman(win: Win, el: ElementHandle<Node>, signal: AbortSignal): Promise<void> {
    // Trial checks actionability (visibility, stability, coverage) without moving the real pointer.
    await el.click({ trial: true, timeout: ACTION_MS });
    this.#throwIfAborted(win, signal);
    const target = await this.#elementCenter(el);
    await this.#movePointerHuman(win, target, signal);
    this.#throwIfAborted(win, signal);
    await win.cdp.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: target.x,
      y: target.y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    let released = false;
    try {
      await sleep(humanClickDelay());
      await win.cdp.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: target.x,
        y: target.y,
        button: "left",
        buttons: 0,
        clickCount: 1,
      });
      released = true;
    } finally {
      if (!released)
        await win.cdp
          .send("Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: target.x,
            y: target.y,
            button: "left",
            buttons: 0,
            clickCount: 1,
          })
          .catch(this.#tolerated);
    }
    this.#throwIfAborted(win, signal);
  }

  #humanText(text: string): string {
    return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  }

  #humanDelayBudget(): number {
    return Math.max(0, Math.min(15_000, this.#opts.guardMs - ACTION_MS - 2_000));
  }

  #fitHumanDelays(delays: number[]): number[] {
    const total = delays.reduce((sum, delay) => sum + delay, 0);
    const budget = this.#humanDelayBudget();
    if (total <= budget || total === 0) return delays;
    const scale = budget / total;
    return delays.map((delay) => Math.floor(delay * scale));
  }

  async #typeHuman(win: Win, text: string, signal: AbortSignal, delays: number[]): Promise<void> {
    const normalized = this.#humanText(text);
    const chars = [...normalized];
    for (const [i, char] of chars.entries()) {
      this.#throwIfAborted(win, signal);
      if (char === "\n" || char === "\t") await win.page.keyboard.insertText(char);
      else await win.page.keyboard.type(char);
      if (i < chars.length - 1) {
        const delay = delays[i] ?? 0;
        if (delay > 0) await sleep(delay);
      }
    }
    this.#throwIfAborted(win, signal);
  }

  async click(key: string, ref: string): Promise<void> {
    const win = this.#win(key);
    await this.#settle(win, () =>
      this.#action(win, "click that", ref, (el, signal) =>
        this.#humanInput(win) ? this.#clickHuman(win, el, signal) : el.click({ timeout: ACTION_MS }),
      ),
    );
  }

  async #uploadTarget(win: Win, el: ElementHandle<Node>) {
    const frame = await el.ownerFrame();
    if (!frame || !win.page.frames().includes(frame)) throw new Error("The upload control is no longer available.");
    const kind = await el.evaluate((node) => {
      if (!(node instanceof HTMLElement) || !node.isConnected || node.matches(":disabled")) return null;
      if (node instanceof HTMLInputElement && node.type === "file" && !node.webkitdirectory) return "input";
      if (
        node instanceof HTMLButtonElement ||
        node instanceof HTMLLabelElement ||
        node.getAttribute("role") === "button" ||
        (node instanceof HTMLInputElement && node.type === "button")
      )
        return "chooser";
      return null;
    });
    if (!kind) throw new Error("Choose an enabled file input or upload button from the latest snapshot.");
    const target: BrowserUploadTarget = {
      kind,
      windowId: win.targetId,
      pageUrl: win.page.url(),
      frameUrl: frame.url(),
    };
    return { frame, target };
  }

  uploadTarget(key: string, ref: string): Promise<BrowserUploadTarget> {
    const win = this.#win(key);
    return this.#action(
      win,
      "inspect the upload control",
      ref,
      async (el) => (await this.#uploadTarget(win, el)).target,
    );
  }

  async upload(
    key: string,
    ref: string,
    approved: BrowserUploadTarget,
    file: BrowserUploadFile,
    assertAuthorized: () => void,
  ): Promise<void> {
    const win = this.#win(key);
    let changed = false;
    let frame: Frame | undefined;
    const onNavigation = (navigated: Frame) => {
      if (!frame || navigated === frame || navigated === win.page.mainFrame()) changed = true;
    };
    win.page.on("framenavigated", onNavigation);
    try {
      await this.#action(win, "select the upload file", ref, async (el) => {
        const current = await this.#uploadTarget(win, el);
        frame = current.frame;
        const assertTarget = () => {
          if (
            changed ||
            this.#wins.get(key) !== win ||
            win.closing ||
            frame?.isDetached() ||
            approved.windowId !== win.targetId ||
            approved.kind !== current.target.kind ||
            approved.pageUrl !== win.page.url() ||
            approved.frameUrl !== frame?.url()
          )
            throw new Error("The upload destination changed. Take a new snapshot and request approval again.");
          assertAuthorized();
        };
        const payload = { name: file.name, mimeType: file.mediaType, buffer: Buffer.from(file.bytes) };
        assertTarget();
        if (approved.kind === "input") {
          await el.setInputFiles(payload, { timeout: ACTION_MS });
          return;
        }
        if (win.onFileChooser) throw new Error("An upload is already waiting for a file chooser.");
        const picker = await el.evaluateHandle(
          (_node, timeout) => (window as OpenPickerWindow).__reiArmOpenFilePicker?.(timeout),
          this.#opts.guardMs,
        );
        let chooser: FileChooser | undefined;
        let timer: number | NodeJS.Timeout | undefined;
        const waiting = new Promise<FileChooser | undefined>((resolve) => {
          win.onFileChooser = (opened) => {
            if (chooser) return false;
            chooser = opened;
            resolve(opened);
            return true;
          };
          timer = setTimeout(resolve, ACTION_MS);
        });
        try {
          assertTarget();
          await el.click({ timeout: ACTION_MS });
          const opened = await waiting;
          if (!opened) throw new Error("The button did not open a file chooser.");
          if ((await opened.element().ownerFrame()) !== frame)
            throw new Error("The file chooser opened in a different frame. Select an upload control in that frame.");
          assertTarget();
          await opened.setFiles(payload, { timeout: ACTION_MS });
          const pickerError = await picker.evaluate((selection) => selection?.finished());
          if (pickerError) throw new Error(pickerError);
        } finally {
          clearTimeout(timer);
          delete win.onFileChooser;
          await picker.evaluate((selection) => selection?.cancel()).catch(this.#tolerated);
          await picker.dispose().catch(this.#tolerated);
          await chooser?.element().dispose().catch(this.#tolerated);
        }
      });
    } finally {
      win.page.off("framenavigated", onNavigation);
    }
  }

  async type(key: string, ref: string, text: string, submit: boolean, slowly?: SlowTyping): Promise<void> {
    const win = this.#win(key);
    if (slowly && [...text].length > SLOW_TYPE_LIMIT)
      throw new Error(`Slow typing is limited to ${SLOW_TYPE_LIMIT} characters.`);
    const type = () =>
      this.#action(win, "type there", ref, async (el, signal) => {
        if (slowly) return this.#typeSlowly(win, el, text, submit, slowly, signal);
        if (this.#humanInput(win)) {
          const normalized = this.#humanText(text);
          const chars = [...normalized];
          const delays = humanTypingDelays(normalized);
          const total = delays.reduce((sum, delay) => sum + delay, 0);
          if (chars.length > 200 || total > this.#humanDelayBudget()) {
            // Long text is pasted by people too; typing it out would exceed the action budget.
            await el.fill(text, { timeout: ACTION_MS });
          } else {
            await el.fill("", { timeout: ACTION_MS });
            await el.focus();
            await this.#typeHuman(win, normalized, signal, delays);
          }
          if (submit) await el.press("Enter", { timeout: ACTION_MS });
          return;
        }
        await el.fill(text, { timeout: ACTION_MS });
        if (submit) await el.press("Enter", { timeout: ACTION_MS });
      });
    await (submit ? this.#settle(win, type) : type());
  }

  async #typeSlowly(
    win: Win,
    el: ElementHandle<Node>,
    text: string,
    submit: boolean,
    slowly: SlowTyping,
    signal: AbortSignal,
  ): Promise<void> {
    const url = win.page.url();
    const cleared = await el
      .fill("", { timeout: ACTION_MS })
      .then(() => true)
      .catch((error: unknown) => {
        if (actionFailure(error)?.reason === "not-fillable") return false;
        throw error;
      });
    if (!cleared) await el.click({ timeout: ACTION_MS });
    // Clicking a custom field can focus another input. Check it before sending any text.
    const { target, focused } = await el.evaluate(describeTypingFn);
    if (!focused || focused.role === "iframe" || focused.role === "frame") {
      throw new BrowserActionError(
        {
          reason: "field-refused",
          message: "Focus moved to another frame. Take a new snapshot and use that field's ref.",
        },
        url,
      );
    }
    const refusal = (cleared && target ? slowly.refusalForField(target) : undefined) ?? slowly.refusalForField(focused);
    if (refusal) throw new BrowserActionError({ reason: "field-refused", message: refusal }, url);
    const options = { delay: 30 };
    if (this.#humanInput(win)) {
      const normalized = this.#humanText(text);
      const delays = this.#fitHumanDelays(humanTypingDelays(normalized, { baseMs: 72 }));
      await this.#typeHuman(win, normalized, signal, delays);
      if (submit) {
        if (cleared) await el.press("Enter", { timeout: ACTION_MS });
        else await win.page.keyboard.press("Enter");
      }
      return;
    }
    // Locator.pressSequentially delegates to this same typing path. Keep the original handle pinned.
    if (cleared) {
      await el.type(text, { ...options, timeout: ACTION_MS + 8_000 });
      if (submit) await el.press("Enter", { timeout: ACTION_MS });
    } else {
      await win.page.keyboard.type(text, options);
      if (submit) await win.page.keyboard.press("Enter");
    }
  }

  async select(key: string, ref: string, values: string[]): Promise<void> {
    const win = this.#win(key);
    await this.#action(win, "select that", ref, (el) => el.selectOption(values, { timeout: ACTION_MS }));
  }

  async scroll(key: string, scroll: BrowserScroll): Promise<void> {
    const win = this.#win(key);
    if ("ref" in scroll) {
      await this.#action(win, "scroll to that", scroll.ref, (el) => el.scrollIntoViewIfNeeded({ timeout: ACTION_MS }));
    } else {
      await this.#guard("scroll", async () => {
        const { width, height } = await this.viewport(key);
        const dy = scroll.direction === "down" ? height : -height;
        for (let page = 0; page < scroll.pages; page++) {
          await this.#dispatch(win, { type: "wheel", x: width / 2, y: height / 2, dx: 0, dy });
        }
      });
    }
    await this.#afterPaint(win);
  }

  async hover(key: string, ref: string): Promise<void> {
    const win = this.#win(key);
    await this.#action(win, "hover over that", ref, async (el, signal) => {
      if (!this.#humanInput(win)) return el.hover({ timeout: ACTION_MS });
      await el.scrollIntoViewIfNeeded({ timeout: ACTION_MS });
      const target = await this.#elementCenter(el);
      await this.#movePointerHuman(win, target, signal);
    });
  }

  async check(key: string, ref: string, checked: boolean): Promise<boolean> {
    const win = this.#win(key);
    return this.#action(win, checked ? "check that" : "uncheck that", ref, async (el) => {
      const info = await el.evaluate(describeFn);
      const role = info?.role.split(/\s+/)[0];
      if (!checked && (role === "radio" || info?.type === "radio"))
        throw new BrowserActionError({ reason: "radio-uncheck" }, win.page.url());
      if (role !== "checkbox" && role !== "radio" && role !== "switch")
        throw new BrowserActionError({ reason: "not-checkable" }, win.page.url());
      const already = (await el.isChecked()) === checked;
      if (!already) await el.setChecked(checked, { timeout: ACTION_MS });
      return already;
    });
  }

  async press(key: string, name: string): Promise<void> {
    const win = this.#win(key);
    this.#acted(win);
    const press = () => this.#withFocus(win, () => this.#guard("press", () => win.page.keyboard.press(name)));
    await (/^(numpad)?enter$/i.test(name) ? this.#settle(win, press) : press()).catch((e: unknown) => {
      throw new Error(`Could not press ${name.slice(0, 40)}: ${first(e)}`);
    });
  }

  async back(key: string): Promise<boolean> {
    const win = this.#win(key);
    this.#acted(win);
    // The response is null for a data: page or a same-document step, so ask the history instead. The blank page the
    // window started on is not a page to go back to.
    const history = (await this.#guard("back", () => win.cdp.send("Page.getNavigationHistory"))) as {
      currentIndex: number;
      entries: { url: string }[];
    };
    if (history.currentIndex <= 0 || history.entries[history.currentIndex - 1]?.url === "about:blank") return false;
    await this.#guard(
      "back",
      () => win.page.goBack({ waitUntil: "domcontentloaded", timeout: NAV_MS }),
      NAV_MS + 5_000,
    ).catch((e: unknown) => {
      if (!/Timeout/i.test(first(e))) throw new Error(`Could not go back: ${first(e)}`);
    });
    return true;
  }

  async screenshot(
    key: string,
    options: { annotate?: boolean } = {},
  ): Promise<{ data: string; mimeType: "image/jpeg"; labels?: ScreenshotLabel[] }> {
    const win = this.#win(key);
    if (options.annotate !== true) {
      const buffer = await this.#guard("screenshot", () =>
        win.page.screenshot({ type: "jpeg", quality: 70, timeout: 15_000 }),
      );
      return { data: buffer.toString("base64"), mimeType: "image/jpeg" };
    }
    return this.#guard("screenshot", () =>
      win.refs.capture(async (bind) => {
        const attr = `data-${randomBytes(6).toString("hex")}`;
        let drawn = false;
        try {
          const tree = await win.page.ariaSnapshotJSON({ mode: "ai", boxes: true, timeout: 20_000 });
          const [width, height] = (await win.page.evaluate("[window.innerWidth, window.innerHeight]")) as [
            number,
            number,
          ];
          const found = labelsOf(tree, { width, height });
          const scope = await bind(found.map(({ label }) => label.ref));
          const tagged = found.flatMap(({ label, box }) => {
            const ref = snapshotRef(scope, label.ref);
            return ref ? [{ label: { ...label, ref }, box }] : [];
          });
          if (tagged.length > 0) {
            drawn = true;
            await win.page.evaluate(
              `(${OVERLAY})(${JSON.stringify({ attr, items: tagged.map((f) => ({ ref: f.label.ref, ...f.box })) })})`,
            );
          }
          const buffer = await win.page.screenshot({ type: "jpeg", quality: 70, timeout: 15_000 });
          return {
            data: buffer.toString("base64"),
            mimeType: "image/jpeg" as const,
            labels: tagged.map((f) => f.label),
          };
        } finally {
          // Even a failed shot must not leave the layer on the user's page.
          if (drawn) await win.page.evaluate(`(${UNOVERLAY})(${JSON.stringify(attr)})`).catch(this.#tolerated);
        }
      }),
    );
  }

  // ---- live view and takeover --------------------------------------------------------------------------------------------

  async startScreencast(key: string, onFrame: (jpeg: Uint8Array) => void): Promise<() => Promise<void>> {
    const win = this.#win(key);
    if (win.screencast) this.#stopScreencast(win);
    const { page, cdp } = this.#activeTarget(win);
    const state = {
      onFrame,
      viewport: undefined as Viewport | undefined,
      timer: undefined as NodeJS.Timeout | undefined,
      frames: 0,
      cdp,
      detachFrame: () => {},
    };
    win.screencast = state;
    state.detachFrame = listenCdp(cdp, "Page.screencastFrame", (raw) => {
      const e = raw as { data: string; sessionId: number; metadata: { deviceWidth?: number; deviceHeight?: number } };
      if (win.screencast !== state || state.cdp !== cdp) return;
      state.frames++;
      void cdp.send("Page.screencastFrameAck", { sessionId: e.sessionId }).catch(this.#tolerated);
      this.#noteViewport(win, state);
      state.onFrame(Buffer.from(e.data, "base64"));
    });
    await this.#guard("start screencast", () =>
      cdp.send("Page.startScreencast", {
        format: "jpeg",
        quality: 60,
        maxWidth: 1280,
        maxHeight: 900,
        everyNthFrame: 1,
      }),
    );
    // An idle page sends no frame: give a new viewer one anyway.
    state.timer = setTimeout(() => {
      if (win.screencast !== state || state.frames > 0) return;
      void page.screenshot({ type: "jpeg", quality: 60, timeout: 5_000 }).then(
        (b) => win.screencast === state && state.onFrame(b),
        () => undefined,
      );
    }, 500);
    return async () => {
      if (win.screencast === state) {
        const currentCdp = state.cdp;
        this.#stopScreencast(win);
        await currentCdp.send("Page.stopScreencast").catch(this.#tolerated);
      }
    };
  }

  async #switchScreencast(win: Win): Promise<void> {
    const { page, cdp } = this.#activeTarget(win);
    await this.#emitTargetState(win, page);
    const state = win.screencast;
    if (!state) return;
    const prevCdp = state.cdp;
    if (prevCdp !== cdp) {
      state.detachFrame();
      await prevCdp.send("Page.stopScreencast").catch(this.#tolerated);
      if (win.screencast !== state || this.#wins.get(win.key) !== win) return;
      state.cdp = cdp;
      state.frames = 0;
      state.viewport = undefined;
      state.detachFrame = listenCdp(cdp, "Page.screencastFrame", (raw) => {
        const e = raw as { data: string; sessionId: number; metadata: { deviceWidth?: number; deviceHeight?: number } };
        if (win.screencast !== state || state.cdp !== cdp) return;
        state.frames++;
        void cdp.send("Page.screencastFrameAck", { sessionId: e.sessionId }).catch(this.#tolerated);
        this.#noteViewport(win, state);
        state.onFrame(Buffer.from(e.data, "base64"));
      });
      await cdp
        .send("Page.startScreencast", {
          format: "jpeg",
          quality: 60,
          maxWidth: 1280,
          maxHeight: 900,
          everyNthFrame: 1,
        })
        .catch(this.#tolerated);
    }
    void page.screenshot({ type: "jpeg", quality: 60, timeout: 5_000 }).then(
      (b) => win.screencast === state && state.onFrame(b),
      () => undefined,
    );
  }

  /** The page area can change (the browser's own UI, a resize); tell the service when it did. */
  #noteViewport(win: Win, state: NonNullable<Win["screencast"]>): void {
    void this.#activeTarget(win)
      .page.evaluate("[window.innerWidth, window.innerHeight]")
      .then(
        (v) => {
          const [width, height] = v as [number, number];
          if (win.screencast !== state || (state.viewport?.width === width && state.viewport.height === height)) return;
          if (state.viewport) this.#emit({ type: "viewport", key: win.key, width, height });
          state.viewport = { width, height };
        },
        () => undefined,
      );
  }

  #stopScreencast(win: Win): void {
    if (win.screencast?.timer) clearTimeout(win.screencast.timer);
    win.screencast?.detachFrame();
    win.screencast = undefined;
  }

  async input(key: string, message: PointerInput): Promise<void> {
    const win = this.#win(key);
    // A key or click that opens an alert is not acknowledged by the page until the dialog is answered, and the answer
    // comes through this same path: return as soon as a dialog is waiting.
    let wake: (() => void) | undefined;
    const dialogUp = new Promise<void>((resolve) => {
      wake = resolve;
      win.onDialog.add(resolve);
    });
    const sent = this.#dispatch(win, message);
    sent.catch(() => undefined);
    try {
      await this.#guard("input", () => Promise.race([sent, dialogUp]));
    } finally {
      if (wake) win.onDialog.delete(wake);
    }
  }

  async #dispatch(win: Win, message: PointerInput): Promise<void> {
    const { cdp } = this.#activeTarget(win);
    switch (message.type) {
      case "mouse":
        await cdp.send("Input.dispatchMouseEvent", win.mapper.mouse(message));
        win.pointer = { x: Math.round(message.x), y: Math.round(message.y) };
        if (message.action === "up") await this.#offerSelect(win);
        break;
      case "wheel":
        await cdp.send("Input.dispatchMouseEvent", win.mapper.wheel(message));
        break;
      case "key":
        await cdp.send("Input.dispatchKeyEvent", win.mapper.key(message));
        break;
      case "text":
        await cdp.send("Input.insertText", { text: message.text });
        break;
    }
  }

  /** After a click: a <select> now has focus, so the PWA shows its own picker (the native one is not in the screencast). */
  async #offerSelect(win: Win): Promise<void> {
    const { page, cdp } = this.#activeTarget(win);
    const state = (await page.evaluate(SELECT_STATE).catch(() => null)) as {
      multiple: boolean;
      options: SelectOption[];
    } | null;
    if (!state) return;
    // Close the native popup that opened, so it does not eat the next click.
    await cdp
      .send("Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        key: "Escape",
        code: "Escape",
        windowsVirtualKeyCode: 27,
        nativeVirtualKeyCode: 27,
      })
      .catch(this.#tolerated);
    await cdp
      .send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Escape",
        code: "Escape",
        windowsVirtualKeyCode: 27,
        nativeVirtualKeyCode: 27,
      })
      .catch(this.#tolerated);
    this.#emit({ type: "select", key: win.key, options: state.options, multiple: state.multiple });
  }

  async setSelectValues(key: string, values: string[]): Promise<void> {
    const win = this.#win(key);
    await this.#guard("select", () =>
      this.#activeTarget(win).page.evaluate(`(${SET_SELECT})(${JSON.stringify(values.slice(0, 200))})`),
    );
  }

  async navigate(key: string, action: "back" | "forward" | "reload"): Promise<void> {
    const win = this.#win(key);
    const { page } = this.#activeTarget(win);
    const opts = { waitUntil: "domcontentloaded" as const, timeout: NAV_MS };
    await this.#guard(
      "navigate",
      async () => {
        if (action === "back") await page.goBack(opts);
        else if (action === "forward") await page.goForward(opts);
        else await page.reload(opts);
      },
      NAV_MS + 5_000,
    ).catch(this.#tolerated);
  }

  async elementAt(key: string, x: number, y: number): Promise<{ role: string; name: string } | null> {
    const win = this.#win(key);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const info = (await this.#activeTarget(win)
      .page.evaluate(`(${DESCRIBE})(document.elementFromPoint(${Math.round(x)}, ${Math.round(y)}))`)
      .catch(() => null)) as ElementInfo | null;
    return info ? { role: info.role, name: info.name } : null;
  }

  async focusedField(key: string): Promise<{ role: string; name: string } | null> {
    const info = await this.describe(key, null);
    return info?.editable ? { role: info.role, name: info.name } : null;
  }

  async startInspection(key: string, kind: InspectionKind): Promise<() => Promise<void>> {
    const win = this.#win(key);
    let state = win.inspection[kind];
    let first = false;
    if (!state) {
      first = true;
      const created: InspectionState = { refs: 1, detach: [] };
      state = created;
      win.inspection[kind] = created;
      created.starting = (
        kind === "network"
          ? this.#attachNetworkInspection(win, created)
          : this.#attachConsoleInspection(win, kind, created)
      )
        .catch((error: unknown) => {
          if (win.inspection[kind] === created) delete win.inspection[kind];
          for (const detach of created.detach.splice(0)) {
            try {
              detach();
            } catch {}
          }
          created.capture?.clear();
          created.capture = undefined;
          throw error;
        })
        .finally(() => {
          created.starting = undefined;
        });
    } else {
      state.refs++;
    }
    const currentState = state;
    try {
      await currentState.starting;
    } catch (error) {
      if (!first) currentState.refs = Math.max(0, currentState.refs - 1);
      throw error;
    }
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      const current = win.inspection[kind];
      if (!current || current !== currentState) return;
      current.refs = Math.max(0, current.refs - 1);
      if (current.refs > 0) return;
      delete win.inspection[kind];
      await this.#detachInspection(win, kind, current);
    };
  }

  async #attachNetworkInspection(win: Win, state: InspectionState): Promise<void> {
    let capture!: CdpNetworkCapture;
    capture = new CdpNetworkCapture({
      emit: (entry: NetworkEntry) => {
        if (win.inspection.network !== state || this.#wins.get(win.key) !== win) return;
        this.#emit({ type: "network", key: win.key, entry });
      },
      readBody: async (requestId) =>
        (await win.cdp.send("Network.getResponseBody", { requestId }).catch(this.#tolerated)) as
          | { body?: unknown; base64Encoded?: unknown }
          | undefined,
    });
    state.capture = capture;
    const methods = [
      "Network.requestWillBeSent",
      "Network.requestWillBeSentExtraInfo",
      "Network.responseReceived",
      "Network.responseReceivedExtraInfo",
      "Network.loadingFinished",
      "Network.loadingFailed",
    ];
    for (const method of methods) {
      state.detach.push(listenCdp(win.cdp, method, (params) => capture.onEvent(method, params)));
    }
    await win.cdp.send("Network.enable", NETWORK_ENABLE_PARAMS);
  }

  async #attachConsoleInspection(win: Win, kind: "console", state: InspectionState): Promise<void> {
    const emit = (entry: ConsoleEntry | undefined) => {
      if (!entry || win.inspection[kind] !== state || this.#wins.get(win.key) !== win) return;
      this.#emit({ type: "console", key: win.key, entry });
    };
    state.detach.push(
      listenCdp(win.cdp, "Log.entryAdded", (params) => emit(consoleFromLog(params))),
      listenCdp(win.cdp, "Runtime.consoleAPICalled", (params) => emit(consoleFromRuntime(params))),
      listenCdp(win.cdp, "Runtime.exceptionThrown", (params) => emit(consoleFromException(params))),
    );
    await win.cdp.send("Log.enable");
  }

  async #detachInspection(win: Win, kind: InspectionKind, state: InspectionState): Promise<void> {
    for (const detach of state.detach.splice(0)) {
      try {
        detach();
      } catch {}
    }
    state.capture?.clear();
    state.capture = undefined;
    await win.cdp.send(kind === "network" ? "Network.disable" : "Log.disable").catch(this.#tolerated);
  }

  async #dropInspection(win: Win, disable: boolean): Promise<void> {
    const inspection = win.inspection;
    win.inspection = {};
    for (const kind of ["network", "console"] as const) {
      const state = inspection[kind];
      if (!state) continue;
      for (const detach of state.detach.splice(0)) {
        try {
          detach();
        } catch {}
      }
      state.capture?.clear();
      state.capture = undefined;
      if (disable) await win.cdp.send(kind === "network" ? "Network.disable" : "Log.disable").catch(this.#tolerated);
    }
  }

  /** With no windows open, drops the connection (Chromium keeps running; the container stops it when no client is left). */
  release(): Promise<void> {
    const run = async (): Promise<void> => {
      await this.#connecting?.catch(() => undefined);
      const browser = this.#browser;
      if (!browser || this.#wins.size > 0 || this.#activePreviews > 0) return;
      this.#releasing = true;
      try {
        await browser.close().catch(this.#tolerated);
        this.#lost(browser); // in case "disconnected" has not fired yet; a no-op once it has
      } finally {
        this.#releasing = false;
      }
    };
    const next = this.#chain.then(run, run);
    this.#chain = next.catch(() => undefined);
    return next;
  }

  /** Renders isolated self-contained HTML inside a disposable incognito context and captures screenshot + diagnostics. */
  async previewHtml(opts: HtmlPreviewOptions): Promise<HtmlPreviewResult> {
    this.#activePreviews++;
    let ctx: BrowserContext | undefined;
    try {
      await this.#chain.catch(() => undefined);
      await this.#ensure();
      const browser = this.#browser;
      if (!browser) throw new Error("The browser is not reachable.");
      const allowSet = new Set(opts.allowOrigins ?? []);
      const timeoutMs = opts.timeoutMs ?? 12_000;
      ctx = await browser.newContext({
        viewport: { width: opts.width, height: opts.height },
        deviceScaleFactor: 1,
        javaScriptEnabled: true,
      });
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      const blockedRequests: string[] = [];
      const failedRequests: string[] = [];

      const page = await ctx.newPage();
      page.on("console", (msg) => {
        const kind = msg.type();
        if (kind !== "error" && kind !== "warning") return;
        if (consoleErrors.length < 20) consoleErrors.push(`[${kind}] ${msg.text().slice(0, 300)}`);
      });
      page.on("pageerror", (err) => {
        if (pageErrors.length < 20) pageErrors.push((err.message || String(err)).slice(0, 300));
      });
      page.on("requestfailed", (req) => {
        const failure = req.failure()?.errorText ?? "failed";
        if (failure === "net::ERR_BLOCKED_BY_CLIENT") return;
        if (failedRequests.length < 15) {
          failedRequests.push(`${req.resourceType()} ${req.url().slice(0, 200)} (${failure})`);
        }
      });

      await page.route("**/*", (route) => {
        const req = route.request();
        const urlStr = req.url();
        let parsed: URL;
        try {
          parsed = new URL(urlStr);
        } catch {
          return void route.abort("blockedbyclient");
        }
        if (parsed.protocol === "about:" || parsed.protocol === "data:" || parsed.protocol === "blob:") {
          return void route.continue();
        }
        const rtype = req.resourceType();
        const assetType = rtype === "script" || rtype === "stylesheet" || rtype === "font" || rtype === "image";
        if ((parsed.protocol === "https:" || parsed.protocol === "http:") && allowSet.has(parsed.origin) && assetType) {
          return void route.continue();
        }
        if (blockedRequests.length < 15) {
          blockedRequests.push(`${rtype} ${parsed.origin}${parsed.pathname}`.slice(0, 200));
        }
        return void route.abort("blockedbyclient");
      });

      await page.setContent(opts.html, { waitUntil: "load", timeout: timeoutMs });
      await page
        .evaluate(
          "new Promise(function(r){requestAnimationFrame(function(){requestAnimationFrame(function(){setTimeout(r,150);});});})",
        )
        .catch(this.#tolerated);

      const metrics = (await page.evaluate(`(() => {
        const de = document.documentElement;
        const body = document.body;
        const scrollWidth = Math.max(de ? de.scrollWidth : 0, body ? body.scrollWidth : 0);
        const clientWidth = de ? de.clientWidth : ${opts.width};
        const scrollHeight = Math.max(de ? de.scrollHeight : 0, body ? body.scrollHeight : 0);
        const rawText = (body && typeof body.innerText === "string" ? body.innerText : "").trim();
        const hasMedia = Boolean(document.querySelector("svg, canvas, img"));
        return {
          scrollWidth,
          clientWidth,
          scrollHeight,
          bodyText: rawText.slice(0, 1200),
          emptyBody: rawText.length === 0 && !hasMedia,
        };
      })()`)) as {
        scrollWidth: number;
        clientWidth: number;
        scrollHeight: number;
        bodyText: string;
        emptyBody: boolean;
      };

      const shotBuffer = await page.screenshot({
        type: "jpeg",
        quality: 80,
        ...(opts.fullPage
          ? {
              clip: {
                x: 0,
                y: 0,
                width: opts.width,
                height: Math.min(Math.max(metrics.scrollHeight, opts.height), 2_400),
              },
            }
          : {}),
      });

      return {
        screenshotBase64: shotBuffer.toString("base64"),
        mimeType: "image/jpeg",
        viewportWidth: opts.width,
        viewportHeight: opts.height,
        scrollWidth: metrics.scrollWidth,
        scrollHeight: metrics.scrollHeight,
        hasHorizontalOverflow: metrics.scrollWidth > metrics.clientWidth + 1,
        bodyText: metrics.bodyText,
        emptyBody: metrics.emptyBody,
        consoleErrors,
        pageErrors,
        blockedRequests,
        failedRequests,
      };
    } finally {
      await ctx?.close().catch(this.#tolerated);
      this.#activePreviews--;
      if (this.#wins.size === 0 && this.#activePreviews === 0) void this.release();
    }
  }

  async close(): Promise<void> {
    this.#stopped = true;
    if (this.#poll) clearInterval(this.#poll);
    this.#poll = undefined;
    for (const win of this.#wins.values()) {
      win.closing = true;
      this.#closePopups(win, false);
      this.#stopScreencast(win);
      void this.#dropInspection(win, false);
      void this.#releaseGeoOrigin(win);
    }
    this.#wins.clear();
    this.#geoOriginCounts.clear();
    this.#finishDownloads("canceled");
    const browser = this.#browser;
    this.#browser = undefined;
    // Disconnects without closing Chromium itself: connectOverCDP's close() only drops the connection.
    await browser?.close().catch(this.#tolerated);
    if (this.#ownDownloadDir && this.#downloadDir) {
      rmSync(this.#downloadDir, { recursive: true, force: true });
      this.#downloadDir = undefined;
      this.#ownDownloadDir = false;
    }
  }
}
