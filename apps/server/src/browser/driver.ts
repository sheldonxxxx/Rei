// What the control plane needs from a browser. The Node adapter (src/node/browser-cdp.ts) implements it with
// playwright-core over the DevTools protocol; tests use a fake. One window per key (the key is the session id), each a
// window of the one Chromium with your profile.
import type { LiveClientMessage } from "@rei/protocol";

export type ActionFailure =
  | { reason: "covered"; coveringElement: string }
  | { reason: "options-not-found"; labels: string[] }
  | { reason: "field-refused"; message: string }
  | {
      reason:
        | "hidden"
        | "disabled"
        | "read-only"
        | "moving"
        | "off-screen"
        | "stale"
        | "earlier-page"
        | "not-checkable"
        | "radio-uncheck"
        | "not-fillable";
    };

/** A known action failure. The tool formats and fences its page-derived details. */
export class BrowserActionError extends Error {
  readonly failure: ActionFailure;
  readonly pageUrl: string;

  constructor(failure: ActionFailure, pageUrl: string) {
    super(failure.reason);
    this.name = "BrowserActionError";
    this.failure = failure;
    this.pageUrl = pageUrl;
  }
}

export interface Viewport {
  width: number;
  height: number;
}
export interface BrowserGeolocation {
  latitude: number;
  longitude: number;
  accuracyMeters?: number;
}
export interface HtmlPreviewOptions {
  html: string;
  width: number;
  height: number;
  fullPage?: boolean;
  allowOrigins?: readonly string[];
  timeoutMs?: number;
}
export interface HtmlPreviewResult {
  screenshotBase64: string;
  mimeType: "image/jpeg";
  viewportWidth: number;
  viewportHeight: number;
  scrollWidth: number;
  scrollHeight: number;
  hasHorizontalOverflow: boolean;
  bodyText: string;
  emptyBody: boolean;
  consoleErrors: string[];
  pageErrors: string[];
  blockedRequests: string[];
  failedRequests: string[];
}
export interface PageInfo {
  url: string;
  title: string;
}
export interface BrowserSnapshot {
  /** The accessibility tree before rewriting refs. */
  raw: string;
  /** Generation of the main frame's document, even if the tree is empty. */
  generation: number;
  /** Playwright prefix (empty or fN) to the prefix Rei exposes (pN or pNfN). */
  prefixes: ReadonlyMap<string, string>;
}
export interface BrowserWait {
  target: "text" | "url" | "ref";
  value: string;
  gone: boolean;
}
export type BrowserScroll = { ref: string } | { direction: "up" | "down"; pages: number };
export const SLOW_TYPE_LIMIT = 500;

/** Checks the actual focus after a slowly action clears or clicks the requested element. */
export interface SlowTyping {
  refusalForField: (element: ElementInfo) => string | undefined;
}
export interface SelectOption {
  label: string;
  value: string;
  selected: boolean;
}
/** One element an annotated screenshot outlines, by the ref the snapshot gives it. */
export interface ScreenshotLabel {
  ref: string;
  role: string;
  name: string;
}
export type DialogKind = "alert" | "confirm" | "prompt" | "beforeunload";

/** What the control plane needs to know about one element: to refuse a secret field, and to name it in a takeover record. */
export interface ElementInfo {
  /** ARIA role (or the tag when it has none). */
  role: string;
  /** Accessible name; falls back to the element's value or text. Clipped. */
  name: string;
  /** The input's type attribute, lower case. */
  type: string | null;
  autocomplete: string | null;
  /** URL of the frame that owns an element resolved by ref. */
  frameUrl?: string | null;
  /** A text-entry field (input other than button-like types, textarea, contenteditable). */
  editable: boolean;
}

/** One request observed while network inspection is enabled for a window. */
export interface NetworkEntry {
  /** CDP request id, unique within the window's capture. */
  id: string;
  url: string;
  method: string;
  /** "fetch", "xhr", "document", "script" and the like. */
  resourceType?: string;
  status?: number;
  statusText?: string;
  /** Epoch milliseconds when the request started. */
  startedAt: number;
  /** Request start to response/load finish, in milliseconds. */
  durationMs?: number;
  sizeBytes?: number;
  mimeType?: string;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  requestBody?: string;
  responseBody?: string;
  /** Network-level failure text when no response completed (e.g. net::ERR_FAILED). */
  failed?: string;
}

/** One console or browser log entry observed while console inspection is enabled for a window. */
export interface ConsoleEntry {
  level: "error" | "warning" | "info" | "log" | "debug" | "other";
  text: string;
  /** Epoch milliseconds. */
  at: number;
  source?: string;
  url?: string;
  line?: number;
}

export type InspectionKind = "network" | "console";

/** A completed or interrupted browser download (without bytes; the driver event carries them separately). */
export interface DriverDownload {
  downloadId?: string;
  name: string;
  size: number;
  mediaType: string;
  path: string;
  state: "complete" | "interrupted";
  error?: string;
}

/** A resource `browser_download(url)` captured inside the page and ready to save to Library. */
export interface CapturedDownload {
  name: string;
  mediaType: string;
  bytes: Uint8Array<ArrayBuffer>;
  url: string;
}

export type DriverEvent =
  /** The window's page changed (navigation, title, or load finished). */
  | { type: "page"; key: string; url: string; title: string }
  /**
   * The window is gone: the user or the page closed it, it crashed, the whole browser restarted, or (a device's
   * window) the device went offline or stopped lending its browser.
   */
  | {
      type: "closed";
      key: string;
      reason: "closed" | "crashed" | "restarted" | "offline" | "withdrawn";
      /** Why a device closed the tab, in its words ("The owner took the tab back."). */
      detail?: string;
    }
  /** A JS dialog. `handled`: the driver already answered it (mode "auto"); else it waits for `handleDialog`. */
  | {
      type: "dialog";
      key: string;
      kind: DialogKind;
      message: string;
      defaultPrompt: string | null;
      handled: boolean;
      accepted: boolean;
    }
  /** A <select> has focus (after a mouse up in a takeover). */
  | { type: "select"; key: string; options: SelectOption[]; multiple: boolean }
  /** The page tried to open another window; the driver closed it. */
  | { type: "popup"; key: string; url: string }
  /** Private-session guard refused a navigation. */
  | { type: "blocked"; key: string; host: string }
  | { type: "viewport"; key: string; width: number; height: number }
  /** Something the agent should know on its next call (a file chooser or a download the driver refused). */
  | { type: "note"; key: string; text: string }
  /** The owner pressed Continue on the in-Chrome takeover card for a device window. */
  | { type: "takeoverContinue"; key: string }
  /** A download began in one of Rei's own windows (after an agent action or an explicit browser_download). */
  | { type: "download.started"; key: string; downloadId?: string; name: string; totalBytes: number }
  /** A download finished or failed; `file` holds the bytes when it fits the limit. */
  | { type: "download"; key: string; download: DriverDownload; file?: Uint8Array }
  /** An on-demand network observation; only emitted while network inspection is active for the window. */
  | { type: "network"; key: string; entry: NetworkEntry }
  /** An on-demand console/log observation; only emitted while console inspection is active for the window. */
  | { type: "console"; key: string; entry: ConsoleEntry };

export type PointerInput = Extract<LiveClientMessage, { type: "mouse" | "wheel" | "key" | "text" }>;

export interface BrowserUploadTarget {
  windowId: string;
  pageUrl: string;
  frameUrl: string;
  kind: "input" | "chooser";
}

export interface BrowserUploadFile {
  name: string;
  mediaType: string;
  bytes: Uint8Array<ArrayBuffer>;
}

export interface BrowserDriver {
  onEvent(listener: (event: DriverEvent) => void): () => void;

  // ---- windows --------------------------------------------------------------------------------------------------
  /**
   * A new window (about:blank, or `url`). Resolves when it is ready. Replaces a window already open for the key.
   * `device`: open it in the owner's browser on that linked device instead of Rei's own (ADR 0033).
   */
  openWindow(key: string, url?: string, device?: string): Promise<PageInfo>;
  closeWindow(key: string): Promise<void>;
  hasWindow(key: string): boolean;
  pageInfo(key: string): Promise<PageInfo>;
  /** CSS pixels of the page area. */
  viewport(key: string): Promise<Viewport>;

  // ---- what the agent does --------------------------------------------------------------------------------------
  goto(key: string, url: string): Promise<PageInfo>;
  snapshot(key: string): Promise<BrowserSnapshot>;
  /** False when the condition still has not held by the timeout. */
  wait(key: string, condition: BrowserWait, timeoutMs: number): Promise<boolean>;
  /** The element behind a ref, or the focused one when `ref` is null; null when there is none. */
  describe(key: string, ref: string | null): Promise<ElementInfo | null>;
  uploadTarget(key: string, ref: string): Promise<BrowserUploadTarget>;
  upload(
    key: string,
    ref: string,
    target: BrowserUploadTarget,
    file: BrowserUploadFile,
    assertAuthorized: () => void,
  ): Promise<void>;
  click(key: string, ref: string): Promise<void>;
  type(key: string, ref: string, text: string, submit: boolean, slowly?: SlowTyping): Promise<void>;
  select(key: string, ref: string, values: string[]): Promise<void>;
  scroll(key: string, scroll: BrowserScroll): Promise<void>;
  hover(key: string, ref: string): Promise<void>;
  /** True if it was already in the requested state. */
  check(key: string, ref: string, checked: boolean): Promise<boolean>;
  press(key: string, name: string): Promise<void>;
  /** False when there was nothing to go back to. */
  back(key: string): Promise<boolean>;
  /** With `annotate`, what can be acted on in the viewport is outlined and tagged with its ref in the picture, and listed in `labels`. */
  screenshot(
    key: string,
    options?: { annotate?: boolean },
  ): Promise<{ data: string; mimeType: "image/jpeg"; labels?: ScreenshotLabel[] }>;
  /** "auto": accept alerts and beforeunload, dismiss the rest, tell the service. "ask": wait for `handleDialog` (a takeover). */
  setDialogMode(key: string, mode: "auto" | "ask"): void;
  /** Marks a window's tab as in (or out of) a human takeover, for device-side cards and notifications. */
  setTakeover?(key: string, info: { active: boolean; reason?: string | null; agent?: string }): void;
  /** Marks this window as expecting a download (an explicit browser_download) for a short window. */
  armDownload(key: string): void;
  /** Captures an http(s)/blob:/data: URL inside the page (its cookies/session apply) for direct Library save. */
  captureDownload(key: string, url: string): Promise<CapturedDownload>;
  /** Container browsers validate downloads against the current Library download limit. */
  setDownloadLimitBytes?(limit: () => number): void;
  /** Refuse navigations (documents and frames) for which this returns false; null: no guard. */
  setNavigationGuard(key: string, allow: ((url: URL) => boolean) | null): void;
  /** Override (or clear with null) geolocation for this window only; optional origin grants permission in container Chromium. */
  setGeolocation?(key: string, location: BrowserGeolocation | null, origin?: string): Promise<void>;

  // ---- live view and takeover -----------------------------------------------------------------------------------
  /** JPEG frames of the window's page area; the returned function stops it. Frames are acknowledged by the driver. */
  startScreencast(key: string, onFrame: (jpeg: Uint8Array) => void): Promise<() => Promise<void>>;
  input(key: string, message: PointerInput): Promise<void>;
  navigate(key: string, action: "back" | "forward" | "reload"): Promise<void>;
  setSelectValues(key: string, values: string[]): Promise<void>;
  handleDialog(key: string, accept: boolean, text?: string): Promise<void>;
  /** The role and accessible name of what is at a point, and of the focused field, for the takeover record. */
  elementAt(key: string, x: number, y: number): Promise<{ role: string; name: string } | null>;
  focusedField(key: string): Promise<{ role: string; name: string } | null>;

  /**
   * Enables on-demand inspection for one window. Calls are reference-counted per window and kind: the first enables
   * CDP listeners/domains (Network/Log) and the returned release function detaches them again when the last ref is
   * released. The driver emits `network` / `console` DriverEvents while capture is active.
   */
  startInspection(key: string, kind: InspectionKind): Promise<() => Promise<void>>;

  /** With no window open, drops the connection to the browser without closing it; the next `openWindow` connects again. */
  release(): Promise<void>;
  close(): Promise<void>;
  /** Renders isolated self-contained HTML inside a disposable incognito context and returns screenshot + diagnostics. */
  previewHtml?(opts: HtmlPreviewOptions): Promise<HtmlPreviewResult>;
}
