// A Device Browser driver over raw per-tab CDP (ADR 0033, spec §4.5 ticket 05): no playwright-core on the device path
// and no Runtime.enable. Snapshots come from Accessibility.getFullAXTree with DOM.describeNode / DOM.resolveNode across
// frames; one-off page helpers run in short-lived randomly named Page.createIsolatedWorld worlds. Page bootstrap hooks
// (download interception and the file pickers) are installed as init scripts without Runtime.enable, and only their
// main-world bridge functions are called directly. Focus emulation is scoped to individual actions.
import { randomBytes } from "node:crypto";
import { OFFLINE_REASON } from "../browser/device-tab-source.ts";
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
import { InputMapper, virtualKeyCode } from "../browser/input.ts";
import { ACTIONABLE, REF, snapshotRef } from "../browser/snapshot-view.ts";
import { LENT_URL, type OpenedTab, type TabSize, type TabSource } from "../browser/tab-source.ts";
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
  consoleFromBinding,
  consoleFromLog,
  consoleInspectionCleanupScript,
  consoleInspectionScript,
  NETWORK_ENABLE_PARAMS,
} from "./browser-inspection.ts";
import { installOpenFilePicker } from "./browser-open-picker.ts";
import {
  ACTION_MS,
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
import { installSaveFilePicker } from "./browser-save-picker.ts";

const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true };
/** How long a frame of another site may take to list its frames. */
const FRAME_TREE_MS = 5_000;
const LINK_ADDRESS_CHARS = 2_000;
/** How long browser_check waits for the page to show the new state. */
const CHECK_SETTLE_MS = 1_000;
const SCREENCAST_INITIAL_MS = 500;
const SCREENCAST_HIDDEN_POLL_MS = 500;
const SCREENCAST_NUDGE_MS = 100;
const SCREENCAST_CAPTURE_TIMEOUT_MS = 5_000;

export interface DirectCdpDriverOptions {
  source: TabSource;
  log: Logger;
  /** The size every new tab is given (default 1280 x 900). */
  window?: TabSize;
  /** Whether the owner enabled human-paced pointer and typing (checked per action). */
  humanInput?: () => boolean;
  /** No browser call waits longer than this (default 30 s). */
  guardMs?: number;
  /** How often a window's url and title are looked at (default 1.5 s). */
  pollMs?: number;
  /** How often a hidden/unfocused tab's live preview polls screenshots (default 500 ms). */
  screencastPollMs?: number;
}

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface AxValue {
  value?: unknown;
}

interface AxNode {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: string };
  name?: { value?: string };
  properties?: { name: string; value?: AxValue }[];
  childIds?: string[];
  backendDOMNodeId?: number;
  frameId?: string;
  parentId?: string;
}

interface ElementMeta {
  tag?: string;
  cursor?: string;
  href?: string | null;
  frameId?: string;
  rect?: Rect;
  contentX?: number;
  contentY?: number;
}

interface FrameDoc {
  frameId: string;
  parentFrameId?: string;
  sessionId?: string;
  loaderId: string;
  url: string;
  prefix: string;
  generation: number;
  backendByRef: Map<string, number>;
  refByBackend: Map<number, string>;
  nextRef: number;
  meta: Map<number, ElementMeta>;
  /** The iframe element in the parent frame, set when a snapshot sees the parent iframe node. */
  hostBackendNodeId?: number;
  /** Temporary per-snapshot mapping from iframe AX backend node id to the child frame id. */
  iframeChildren?: Map<number, string>;
}

interface ChildSession {
  targetId: string;
  type: string;
  url?: string;
  parentFrameId?: string;
  /** The child session this frame is nested in; undefined for a frame of the tab's own page. */
  parentSessionId?: string;
}

interface FileChooserOpened {
  backendNodeId: number;
  frameId?: string;
}

interface ScreencastState {
  onFrame: (jpeg: Uint8Array) => void;
  viewport: Viewport | undefined;
  timer: NodeJS.Timeout | undefined;
  pollTimer: NodeJS.Timeout | undefined;
  pollAt: number | undefined;
  frames: number;
  visible: boolean | undefined;
  capturing: boolean;
  captureAgain: boolean;
  unchanged: number;
  lastCapturedData: string | undefined;
}

interface WindowState {
  key: string;
  tabId: string;
  docs: Map<string, FrameDoc>;
  mainFrameId: string;
  nextGeneration: number;
  nextFramePrefix: number;
  framePrefixes: Map<string, string>;
  childSessions: Map<string, ChildSession>;
  url: string;
  title: string;
  lastEmittedUrl?: string;
  looking?: boolean;
  lookAgain?: boolean;
  pointer: HumanPoint;
  docGeneration: number;
  /** Counts every change of the main frame's address the browser reported. */
  addressSeq: number;
  docSettled: boolean;
  expectNetQuiet: boolean;
  netQuietSeen: boolean;
  onNetQuiet: Set<() => void>;
  mapper: InputMapper;
  dialogMode: "auto" | "ask";
  dialog: { kind: DialogKind; message: string; defaultPrompt: string | null } | undefined;
  onDialog: Set<() => void>;
  onInterceptedDownload: Set<() => void>;
  uploadChooser?: (event: FileChooserOpened) => boolean;
  guard: ((url: URL) => boolean) | null;
  fetchKey: string;
  fetchKeys: Map<string, string>;
  downloadBinding: string;
  downloadNonce: string;
  downloadsFromPage: PageDownloadReceiver;
  downloadHints: DownloadHint[];
  lastInterceptedDownloadAt?: number;
  screencast: ScreencastState | undefined;
  closing: boolean;
  lastAgentActionAt: number;
  downloadArmedAt?: number;
  savePickerScriptId?: string;
  savePickerInstalling?: boolean;
  listeners: Map<string, Set<(params: unknown, sessionId?: string) => void>>;
  /** On-demand network/console inspection state (listeners + refs). Empty until a tool enables it. */
  inspection: {
    network?: DirectInspectionState;
    console?: DirectInspectionState;
  };
}

interface DirectInspectionState {
  refs: number;
  starting?: Promise<void>;
  detach: (() => void)[];
  capture?: CdpNetworkCapture;
  consoleBinding?: string;
  consoleScriptId?: string;
}

interface FrameDesc {
  frameId: string;
  parentFrameId?: string;
  loaderId: string;
  url: string;
  sessionId?: string;
}

interface IsolatedWorld {
  contextId: number;
  sessionId?: string;
  frameId: string;
}

interface Target {
  doc: FrameDoc;
  backendNodeId: number;
}

interface ElementState {
  stale: boolean;
  tag?: string;
  type?: string | null;
  role?: string;
  disabled?: boolean;
  readOnly?: boolean;
  editable?: boolean;
  fillable?: boolean;
  visible?: boolean;
  rect?: Rect;
  cursor?: string;
}

interface SnapshotResult {
  snapshot: BrowserSnapshot;
  labels?: { label: ScreenshotLabel; box: Rect }[];
}

interface FetchPausedEvent {
  requestId: string;
  frameId?: string;
  request: { url: string; method?: string };
  responseStatusCode?: number;
  responseHeaders?: { name: string; value: string }[];
  responseErrorReason?: string;
}

interface DomSnapshotDocument {
  frameId?: number | string;
  scrollOffsetX?: number;
  scrollOffsetY?: number;
  nodes?: {
    backendNodeId?: number[];
    attributes?: unknown[][];
  };
  layout?: {
    nodeIndex?: number[];
    styles?: unknown[][];
    bounds?: number[] | number[][];
  };
}

interface DomSnapshotResult {
  documents?: DomSnapshotDocument[];
  strings?: string[];
}

/** A failed Page.navigate result, thrown inside #settle so the aborted navigation does not wait for page load. */
class NavigationFailure extends Error {
  readonly errorText: string;
  constructor(errorText: string) {
    super(errorText);
    this.name = "NavigationFailure";
    this.errorText = errorText;
  }
}

const ROLES: Record<string, string> = {
  RootWebArea: "generic",
  StaticText: "text",
  InlineTextBox: "text",
  ListMarker: "text",
  LabelText: "generic",
  MenuListPopup: "none",
  Iframe: "iframe",
  IframePresentational: "iframe",
};
const isIframeRole = (role: string | undefined): boolean =>
  role === "Iframe" || role === "IframePresentational" || role === "iframe";
const SKIP_ROLES = new Set(["InlineTextBox", "ListMarker", "MenuListPopup"]);
const TEXT_CHILD_SKIP_ROLES = new Set([
  "button",
  "link",
  "heading",
  "checkbox",
  "radio",
  "switch",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "slider",
  "spinbutton",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "treeitem",
  "img",
  "image",
]);
const KEY_COMMANDS: Record<string, string> = { a: "selectAll", c: "copy", x: "cut", v: "paste", z: "undo", y: "redo" };
const SHIFT_KEY_COMMANDS: Record<string, string> = { z: "redo" };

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
  for (const line of message.split("\n").reverse()) {
    const detail = line.trim().replace(/^(?:\d+ × )?-\s*/, "");
    const blockedBy = /^(.+) intercepts pointer events$/.exec(detail)?.[1];
    if (blockedBy) return { reason: "covered", coveringElement: coveringElement(blockedBy) };
    const reason = ACTION_REASONS.find(([pattern]) => pattern.test(detail))?.[1];
    if (reason) return { reason };
  }
  const headline = first(error);
  if (
    /not found|resolved to 0|no node|No node with given id|Execution context was destroyed|Cannot find context/i.test(
      headline,
    )
  )
    return { reason: "stale" };
  return undefined;
}

const normalizeText = (value: unknown): string =>
  String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();

const escapeName = (value: string): string => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
const quote = (value: string): string => `"${escapeName(value)}"`;
/**
 * A link's address as one snapshot line: line breaks and tabs are dropped as browsers do when they read a URL, other white
 * space and control characters are percent-encoded, and the length is capped.
 */
function linkAddress(href: string): string {
  const clean = href
    .replace(/[\t\n\r]/g, "")
    .trim()
    .replace(/[\s\p{Cc}]/gu, (char) => encodeURIComponent(char));
  return clean.length > LINK_ADDRESS_CHARS ? `${clean.slice(0, LINK_ADDRESS_CHARS)}…` : clean;
}
const addPoint = (a: HumanPoint, b: HumanPoint): HumanPoint => ({ x: a.x + b.x, y: a.y + b.y });

function decodeKeySpec(spec: string): {
  key: string;
  code: string;
  modifiers: number;
  text?: string;
  command?: string;
  windowsVirtualKeyCode?: number;
  nativeVirtualKeyCode?: number;
} {
  const parts = spec.split("+");
  let modifiers = 0;
  while (parts.length > 1) {
    const mod = parts[0]!.toLowerCase();
    if (mod === "alt" || mod === "option") modifiers |= 1;
    else if (mod === "control" || mod === "ctrl") modifiers |= 2;
    else if (mod === "meta" || mod === "command" || mod === "cmd") modifiers |= 4;
    else if (mod === "shift") modifiers |= 8;
    else break;
    parts.shift();
  }
  const name = parts.join("+");
  const named: Record<
    string,
    {
      key: string;
      code: string;
      vk?: number;
      text?: string;
    }
  > = {
    enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
    numpadenter: { key: "Enter", code: "NumpadEnter", vk: 13, text: "\r" },
    tab: { key: "Tab", code: "Tab", vk: 9 },
    escape: { key: "Escape", code: "Escape", vk: 27 },
    esc: { key: "Escape", code: "Escape", vk: 27 },
    backspace: { key: "Backspace", code: "Backspace", vk: 8 },
    delete: { key: "Delete", code: "Delete", vk: 46 },
    arrowup: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
    arrowdown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
    arrowleft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
    arrowright: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
    home: { key: "Home", code: "Home", vk: 36 },
    end: { key: "End", code: "End", vk: 35 },
    pageup: { key: "PageUp", code: "PageUp", vk: 33 },
    pagedown: { key: "PageDown", code: "PageDown", vk: 34 },
    insert: { key: "Insert", code: "Insert", vk: 45 },
    space: { key: " ", code: "Space", vk: 32, text: " " },
  };
  const lower = name.toLowerCase();
  let key = name;
  let code = "";
  let vk: number | undefined;
  let text: string | undefined;
  if (named[lower]) {
    const n = named[lower]!;
    key = n.key;
    code = n.code;
    vk = n.vk;
    text = n.text;
  } else if (/^F([1-9]|1[0-2])$/i.test(name)) {
    const n = Number(name.slice(1).toUpperCase());
    key = `F${n}`;
    code = `F${n}`;
    vk = 111 + n;
  } else if (name.length === 1) {
    const upper = name.toUpperCase();
    if (/[A-Z]/.test(upper)) code = `Key${upper}`;
    else if (/[0-9]/.test(upper)) code = `Digit${upper}`;
    else {
      const punct: Record<string, string> = {
        ";": "Semicolon",
        "=": "Equal",
        ",": "Comma",
        "-": "Minus",
        ".": "Period",
        "/": "Slash",
        "`": "Backquote",
        "[": "BracketLeft",
        "\\": "Backslash",
        "]": "BracketRight",
        "'": "Quote",
      };
      code = punct[name] ?? "";
    }
    if (modifiers & 8 && /[a-z]/i.test(name)) key = upper;
    else if (/[a-z]/i.test(name)) key = name;
    else key = name;
    vk = virtualKeyCode(key, code);
    if (!(modifiers & (1 | 2 | 4))) text = key;
  }
  if (modifiers & 8 && key.length === 1 && /[a-z]/.test(key)) {
    key = key.toUpperCase();
    if (text) text = key.toUpperCase();
    if (!vk) vk = virtualKeyCode(key, code);
  }
  const command =
    modifiers & (2 | 4) && !(modifiers & 1) && key.length === 1
      ? (modifiers & 8 ? SHIFT_KEY_COMMANDS : KEY_COMMANDS)[key.toLowerCase()]
      : undefined;
  return {
    key,
    code,
    modifiers,
    ...(text !== undefined && !command ? { text } : {}),
    ...(command ? { command } : {}),
    ...(vk !== undefined ? { windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk } : {}),
  };
}

/** Where an element can be clicked in its frame's viewport, or why it cannot; undefined when the page did not say. */
type HitTest = { x: number; y: number } | { coveringElement: string } | { offScreen: true } | undefined;

/** Page helpers of the hit tests: what is on top at a point (open shadow roots included), and a short name for it. */
const HIT_TEST = `
  const contains = (root, node) => {
    for (let n = node; n; n = n.parentElement ?? (n.getRootNode && n.getRootNode().host) ?? null) {
      if (n === root) return true;
    }
    return false;
  };
  const pierce = (el, x, y) => {
    let top = document.elementFromPoint(x, y);
    const seen = new Set();
    while (top && !seen.has(top)) {
      seen.add(top);
      const root = top.shadowRoot;
      if (root && typeof root.elementFromPoint === "function") {
        const inner = root.elementFromPoint(x, y);
        if (inner && inner !== top) { top = inner; continue; }
      }
      const ownRoot = el.getRootNode ? el.getRootNode() : null;
      if (ownRoot && ownRoot.nodeType === 11 && ownRoot.host === top && typeof ownRoot.elementFromPoint === "function") {
        const inner = ownRoot.elementFromPoint(x, y);
        if (inner && inner !== top) { top = inner; continue; }
      }
      break;
    }
    return top;
  };
  const nameOf = (top) => {
    const tag = top.tagName.toLowerCase();
    const id = top.id ? "#" + top.id : "";
    const classes = top.classList && top.classList.length > 0 ? "." + Array.from(top.classList).slice(0, 2).join(".") : "";
    const label = String(top.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 60);
    return "<" + tag + id + classes + (label ? ' "' + label + '"' : "") + ">";
  };
`;

/** Page helper: where an iframe's own viewport starts in the page around it. */
const FRAME_ORIGIN = `
  const frameOrigin = (host) => {
    const rect = host.getBoundingClientRect();
    const style = getComputedStyle(host);
    return {
      x: rect.left + (host.clientLeft || 0) + (parseFloat(style.paddingLeft) || 0),
      y: rect.top + (host.clientTop || 0) + (parseFloat(style.paddingTop) || 0),
    };
  };
`;

/**
 * Runs on an iframe element with a point of the iframe's viewport: scrolls the boxes around the iframe and then the page
 * until the point shows, and answers with the point in this page, or what this page shows there instead of the iframe.
 */
const THROUGH_FRAME = `function(x, y) {
  ${HIT_TEST}
  ${FRAME_ORIGIN}
  const at = () => { const origin = frameOrigin(this); return { x: origin.x + x, y: origin.y + y }; };
  /** How far to scroll so that value, outside start..end, lands in the middle. */
  const off = (value, start, end) => (value < start || value >= end ? value - (start + end) / 2 : 0);
  const show = (box, scroller) => {
    const point = at();
    const left = off(point.x, box.left, box.right);
    const top = off(point.y, box.top, box.bottom);
    if (left || top) scroller.scrollBy({ left, top, behavior: "instant" });
  };
  const up = (el) => el.parentElement ?? (el.getRootNode && el.getRootNode().host) ?? null;
  for (let box = up(this); box && box !== document.documentElement; box = up(box)) {
    const style = getComputedStyle(box);
    if (/auto|scroll|hidden/.test(style.overflowX + " " + style.overflowY)) show(box.getBoundingClientRect(), box);
  }
  show({ left: 0, top: 0, right: innerWidth, bottom: innerHeight }, window);
  const point = at();
  const px = Math.round(point.x);
  const py = Math.round(point.y);
  const top = pierce(this, px, py);
  if (!top) return { offScreen: true };
  return top === this ? { x: px, y: py } : { coveringElement: nameOf(top) };
}`;

/** What browser_check goes by: the control's kind and whether it is on. */
const CHECK_STATE = `function() {
  const describe = ${DESCRIBE};
  const info = describe(this);
  const today = this.type === "checkbox" || this.type === "radio"
    ? Boolean(this.checked)
    : this.getAttribute("aria-checked") === "true";
  return { role: info ? String(info.role || "").split(/\\s+/)[0] : "", type: info ? info.type : null, checked: today, attached: this.isConnected };
}`;

export class DirectCdpDriver implements BrowserDriver {
  readonly #opts: Required<Pick<DirectCdpDriverOptions, "guardMs" | "pollMs" | "screencastPollMs">> &
    DirectCdpDriverOptions;
  /** Logs a step that may fail without harm at debug level, then carries on (`tolerate` in util/log.ts). */
  readonly #tolerated: (error: unknown) => undefined;
  readonly #listeners = new Set<(event: DriverEvent) => void>();
  readonly #wins = new Map<string, WindowState>();
  readonly #byTab = new Map<string, WindowState>();
  readonly #off: (() => void)[];
  readonly #chain = { current: Promise.resolve() as Promise<unknown> };
  #downloadLimit: (() => number) | undefined;
  #poll: NodeJS.Timeout | undefined;
  #stopped = false;

  constructor(opts: DirectCdpDriverOptions) {
    this.#opts = { guardMs: 30_000, pollMs: 1_500, screencastPollMs: SCREENCAST_HIDDEN_POLL_MS, ...opts };
    this.#tolerated = tolerate(this.#opts.log, "browser.step_tolerated", { driver: "direct" });
    this.#off = [
      this.#opts.source.onEvent((tabId, method, params, sessionId) =>
        this.#onTabEvent(tabId, method, params, sessionId),
      ),
      this.#opts.source.onClosed((tabId, reason) => this.#onTabClosed(tabId, reason)),
      this.#opts.source.onOpened((tab, openerTabId) => void this.#onPopup(tab, openerTabId)),
    ];
    this.#startPolling();
  }

  onEvent(listener: (event: DriverEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(event: DriverEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch (error) {
        this.#opts.log.warn("browser.listener_failed", classifyError(error));
      }
    }
  }

  /** The window key whose page is this device tab. */
  keyOfTab(tabId: string): string | undefined {
    return this.#byTab.get(tabId)?.key;
  }

  #startPolling(): void {
    this.#poll ??= setInterval(() => {
      for (const win of this.#wins.values()) void this.#look(win);
    }, this.#opts.pollMs);
    this.#poll.unref?.();
  }

  #send(
    win: WindowState,
    method: string,
    params?: object,
    sessionId?: string,
    options?: { background?: boolean },
  ): Promise<unknown> {
    return this.#opts.source.send(win.tabId, method, params, sessionId, options);
  }

  #listen(win: WindowState, method: string, listener: (params: unknown, sessionId?: string) => void): () => void {
    const set = win.listeners.get(method) ?? new Set();
    win.listeners.set(method, set);
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) win.listeners.delete(method);
    };
  }

  #dispatch(win: WindowState, method: string, params: unknown, sessionId?: string): void {
    const set = win.listeners.get(method);
    if (!set) return;
    for (const listener of [...set]) {
      try {
        listener(params, sessionId);
      } catch (error) {
        this.#opts.log.warn("browser.listener_failed", classifyError(error));
      }
    }
  }

  #wakeNetQuiet(win: WindowState): void {
    for (const wake of win.onNetQuiet) wake();
    win.onNetQuiet.clear();
  }

  #wakeInterceptedDownloads(win: WindowState): void {
    for (const wake of win.onInterceptedDownload) wake();
  }

  // ---- events ---------------------------------------------------------------------------------------------------------

  #onTabEvent(tabId: string, method: string, params: unknown, sessionId?: string): void {
    const win = this.#byTab.get(tabId);
    if (!win) return;
    const p = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;
    switch (method) {
      case "Target.attachedToTarget": {
        const childId = typeof p.sessionId === "string" ? p.sessionId : undefined;
        const info = (p.targetInfo ?? {}) as Record<string, unknown>;
        if (childId && info.type === "iframe") {
          win.childSessions.set(childId, {
            targetId: typeof info.targetId === "string" ? info.targetId : childId,
            type: "iframe",
            url: typeof info.url === "string" ? info.url : undefined,
            parentFrameId: typeof info.parentFrameId === "string" ? info.parentFrameId : undefined,
            ...(sessionId !== undefined ? { parentSessionId: sessionId } : {}),
          });
          // A session only attaches the frames of its own page: each one has to ask for the frames nested in it.
          void this.#send(win, "Target.setAutoAttach", AUTO_ATTACH, childId).catch(this.#tolerated);
          void this.#send(win, "Runtime.addBinding", { name: win.downloadBinding }, childId).catch(this.#tolerated);
          if (win.inspection.network) {
            void this.#send(win, "Network.enable", NETWORK_ENABLE_PARAMS, childId).catch(this.#tolerated);
          }
          if (win.inspection.console) void this.#send(win, "Log.enable", {}, childId).catch(this.#tolerated);
          if (win.fetchKey || win.fetchKeys.size > 0) void this.#updateFetchSession(win, childId);
        }
        break;
      }
      case "Target.detachedFromTarget": {
        const childId = typeof p.sessionId === "string" ? p.sessionId : undefined;
        if (childId) this.#dropChildSession(win, childId);
        break;
      }
      case "Target.targetInfoChanged": {
        const info = (p.targetInfo ?? {}) as Record<string, unknown>;
        for (const child of win.childSessions.values()) {
          if (info.targetId === child.targetId) {
            if (typeof info.url === "string") child.url = info.url;
          }
        }
        break;
      }
      case "Page.frameNavigated": {
        const frame = p.frame as { id?: string; parentId?: string; url?: string } | undefined;
        if (!frame?.id) break;
        if (!sessionId && !frame.parentId) {
          win.mainFrameId = frame.id;
          if (typeof frame.url === "string") win.url = frame.url;
          win.addressSeq++;
          win.docs.clear();
          win.docGeneration++;
          win.docSettled = false;
          win.expectNetQuiet = true;
          win.netQuietSeen = false;
          this.#wakeNetQuiet(win);
          // Runtime.addBinding lives per execution context: re-arm the download binding in the new document.
          void this.#send(win, "Runtime.addBinding", { name: win.downloadBinding }).catch(this.#tolerated);
          if (win.inspection.console?.consoleBinding) {
            void this.#send(win, "Runtime.addBinding", { name: win.inspection.console.consoleBinding }).catch(
              () => undefined,
            );
          }
          void this.#look(win);
        } else {
          this.#retireFrame(win, frame.id);
        }
        this.#nudgeScreencast(win);
        break;
      }
      case "Page.navigatedWithinDocument": {
        if (typeof p.frameId === "string" && p.frameId === win.mainFrameId && typeof p.url === "string") {
          win.url = p.url;
          win.addressSeq++;
          void this.#look(win);
          this.#nudgeScreencast(win);
        }
        break;
      }
      case "Page.loadEventFired":
      case "Page.domContentEventFired":
        void this.#look(win);
        this.#nudgeScreencast(win);
        break;
      case NET_QUIET_EVENT:
        win.netQuietSeen = true;
        this.#wakeNetQuiet(win);
        this.#nudgeScreencast(win);
        break;
      case "Runtime.bindingCalled": {
        if (p.name === win.downloadBinding && typeof p.payload === "string") {
          win.downloadsFromPage.message(p.payload, win.downloadNonce);
        }
        break;
      }
      case "Fetch.requestPaused":
        void this.#onPaused(win, p as unknown as FetchPausedEvent, sessionId).catch((error) =>
          this.#opts.log.warn("browser.fetch_failed", classifyError(error)),
        );
        break;
      case "Page.javascriptDialogOpening":
        void this.#onDialog(win, p);
        break;
      case "Page.fileChooserOpened":
        this.#onFileChooserOpened(win, p);
        break;
      case "Page.screencastFrame":
        this.#onScreencastFrame(win, p);
        break;
      case "Page.screencastVisibilityChanged":
        this.#onScreencastVisibilityChanged(win, p);
        break;
      default:
        break;
    }
    this.#dispatch(win, method, params, sessionId);
  }

  #onTabClosed(tabId: string, reason: string): void {
    const win = this.#byTab.get(tabId);
    if (!win) return;
    this.#byTab.delete(tabId);
    if (win.closing) return;
    win.closing = true;
    if (this.#wins.get(win.key) === win) this.#wins.delete(win.key);
    this.#wakeNetQuiet(win);
    this.#wakeInterceptedDownloads(win);
    win.onInterceptedDownload.clear();
    this.#stopScreencast(win);
    void this.#dropInspection(win, false);
    win.downloadsFromPage.clear();
    win.downloadHints = [];
    for (const wake of win.onDialog) wake();
    win.onDialog.clear();
    if (reason === OFFLINE_REASON) {
      this.#emit({ type: "closed", key: win.key, reason: "offline" });
      return;
    }
    const detail = reason && reason !== "closed" && reason !== "detached" ? reason : undefined;
    this.#emit({
      type: "closed",
      key: win.key,
      reason: "closed",
      ...(detail ? { detail } : {}),
    });
  }

  async #onPopup(tab: OpenedTab, openerTabId: string): Promise<void> {
    const opener = this.#byTab.get(openerTabId);
    if (!opener || opener.dialogMode === "ask") return;
    await sleep(250);
    const url = tab.url === "about:blank" ? "" : tab.url;
    await this.#opts.source.close(tab.tabId).catch(this.#tolerated);
    this.#emit({ type: "popup", key: opener.key, url });
  }

  /** A frame's session ended, and with it the sessions of the frames nested in it. */
  #dropChildSession(win: WindowState, childId: string): void {
    win.childSessions.delete(childId);
    win.fetchKeys.delete(childId);
    for (const doc of [...win.docs.values()]) {
      if (doc.sessionId === childId) this.#retireFrame(win, doc.frameId);
    }
    for (const [id, child] of [...win.childSessions]) {
      if (child.parentSessionId === childId) this.#dropChildSession(win, id);
    }
  }

  #retireFrame(win: WindowState, frameId: string): void {
    const toRemove = new Set<string>([frameId]);
    let added = true;
    while (added) {
      added = false;
      for (const doc of win.docs.values()) {
        if (doc.parentFrameId && toRemove.has(doc.parentFrameId) && !toRemove.has(doc.frameId)) {
          toRemove.add(doc.frameId);
          added = true;
        }
      }
    }
    for (const id of toRemove) win.docs.delete(id);
  }

  async #look(win: WindowState): Promise<void> {
    if (win.closing || this.#wins.get(win.key) !== win) return;
    if (win.looking) {
      win.lookAgain = true;
      return;
    }
    win.looking = true;
    try {
      const previousTitle = win.title;
      const previousUrl = win.lastEmittedUrl ?? win.url;
      const title = await this.#readTitle(win).catch(() => win.title);
      if (win.closing || this.#wins.get(win.key) !== win) return;
      if (title !== previousTitle || win.url !== previousUrl) {
        win.title = title;
        win.lastEmittedUrl = win.url;
        this.#emit({ type: "page", key: win.key, url: win.url, title });
      }
    } finally {
      win.looking = false;
      if (win.lookAgain && !win.closing && this.#wins.get(win.key) === win) {
        win.lookAgain = false;
        void this.#look(win);
      }
    }
  }

  async #readTitle(win: WindowState): Promise<string> {
    const doc = win.docs.get(win.mainFrameId);
    if (!doc) {
      const docs = await this.#refreshDocs(win);
      if (!docs.length) return win.title;
    }
    const main = win.docs.get(win.mainFrameId);
    if (!main) return win.title;
    const result = (await within(
      this.#send(win, "Accessibility.getFullAXTree", { frameId: main.frameId, depth: 1 }, main.sessionId, {
        background: true,
      }),
      2_000,
    )) as { nodes?: AxNode[] } | undefined;
    const root = result?.nodes?.find((n) => n.role?.value === "RootWebArea") ?? result?.nodes?.[0];
    const title = typeof root?.name?.value === "string" ? root.name.value : win.title;
    return title;
  }

  // ---- windows and frames -----------------------------------------------------------------------------------------------

  #win(key: string): WindowState {
    const win = this.#wins.get(key);
    if (!win || win.closing) throw new Error("No page is open. Call browser_open first.");
    return win;
  }

  #acted(win: WindowState): void {
    win.lastAgentActionAt = Date.now();
  }

  #pageDownloadConfig(win: WindowState): DownloadInterceptConfig {
    return {
      binding: win.downloadBinding,
      nonce: win.downloadNonce,
      maxBytes: this.#downloadLimit?.() ?? DEFAULT_DOWNLOAD_LIMIT,
    };
  }

  #pageDownloadCanStart(win: WindowState): boolean {
    return (
      win.dialogMode === "auto" &&
      this.#wins.get(win.key) === win &&
      !win.closing &&
      isAgentDownload(win.lastAgentActionAt, win.downloadArmedAt, Date.now())
    );
  }

  #bootstrapSource(win: WindowState): string {
    const config = this.#pageDownloadConfig(win);
    return [
      `window.__reiDownloadConfig = ${JSON.stringify(config)};`,
      `(${installOpenFilePicker.toString()})();`,
      `(${installDownloadIntercept.toString()})();`,
      `(${installSaveFilePicker.toString()})();`,
    ].join("\n");
  }

  async #addInitScript(win: WindowState, source: string): Promise<string | undefined> {
    const result = (await this.#send(win, "Page.addScriptToEvaluateOnNewDocument", { source })) as
      | { identifier?: string }
      | undefined;
    return result?.identifier;
  }

  async #setupWindow(win: WindowState): Promise<void> {
    await this.#send(win, "Page.enable").catch(this.#tolerated);
    await this.#send(win, "Page.setLifecycleEventsEnabled", { enabled: true }).catch(this.#tolerated);
    await this.#send(win, "Page.setInterceptFileChooserDialog", { enabled: true }).catch(this.#tolerated);
    await this.#send(win, "Target.setAutoAttach", AUTO_ATTACH).catch(this.#tolerated);
    await this.#send(win, "Runtime.addBinding", { name: win.downloadBinding }).catch((error) =>
      this.#opts.log.warn("browser.download_binding_failed", classifyError(error)),
    );
    const bootstrap = this.#bootstrapSource(win);
    await this.#addInitScript(win, bootstrap).catch(this.#tolerated);
    await this.#evalMain(win, bootstrap).catch(this.#tolerated);
    await this.#refreshDocs(win);
    await this.#updateFetch(win);
  }

  openWindow(key: string, url?: string): Promise<PageInfo> {
    // Nobody waits for an attempt that took too long: a tab it still opens would have no owner, so it is closed.
    let gaveUp = false;
    const stillWanted = () => {
      if (gaveUp) throw new Error("the browser took too long to open it");
    };
    const run = async (): Promise<PageInfo> => {
      if (this.#stopped) throw new Error("The browser is shutting down.");
      if (this.#wins.has(key)) await this.closeWindow(key);
      const lent = url === LENT_URL;
      const size = this.#opts.window ?? { width: 1280, height: 900 };
      let tab: OpenedTab | undefined;
      let opened: WindowState | undefined;
      try {
        if (lent) {
          if (!this.#opts.source.adoptLent) throw new Error("This browser has no lent tabs");
          tab = await this.#opts.source.adoptLent();
        } else {
          tab = await this.#opts.source.open("about:blank", size);
        }
        stillWanted();
        const downloadBinding = `${DOWNLOAD_BINDING_PREFIX}${randomBytes(8).toString("hex")}`;
        const downloadNonce = randomBytes(16).toString("hex");
        let win!: WindowState;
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
          tabId: tab.tabId,
          docs: new Map(),
          mainFrameId: "",
          nextGeneration: 0,
          nextFramePrefix: 0,
          framePrefixes: new Map(),
          childSessions: new Map(),
          url: tab.url,
          title: tab.title,
          lastEmittedUrl: tab.url,
          pointer: { x: Math.round(size.width / 2), y: Math.round(size.height / 2) },
          docGeneration: 1,
          addressSeq: 0,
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
          fetchKeys: new Map(),
          downloadBinding,
          downloadNonce,
          downloadsFromPage,
          downloadHints: [],
          screencast: undefined,
          closing: false,
          lastAgentActionAt: 0,
          listeners: new Map(),
          inspection: {},
        };
        opened = win;
        this.#wins.set(key, win);
        this.#byTab.set(tab.tabId, win);
        await this.#setupWindow(win);
        stillWanted();
        if (url && !lent) {
          await this.goto(key, url);
        } else {
          const frame = (await this.#send(win, "Page.getFrameTree").catch(this.#tolerated)) as
            | { frameTree?: { frame?: { url?: string } } }
            | undefined;
          if (frame?.frameTree?.frame?.url) win.url = frame.frameTree.frame.url;
          win.title = await this.#readTitle(win).catch(() => win.title);
        }
        stillWanted();
        return { url: win.url, title: win.title };
      } catch (error) {
        if (tab) {
          await this.#opts.source.close(tab.tabId).catch(this.#tolerated);
        }
        // A later attempt may hold the key by now.
        if (opened && this.#wins.get(key) === opened) this.#wins.delete(key);
        if (tab) this.#byTab.delete(tab.tabId);
        throw new Error(`Could not open a browser window: ${first(error)}`);
      }
    };
    const open = () =>
      this.#guard("open window", run, this.#opts.guardMs, () => {
        gaveUp = true;
      });
    const next = this.#chain.current.then(open, open);
    this.#chain.current = next.catch(() => undefined);
    return next;
  }

  async setGeolocation(key: string, location: BrowserGeolocation | null): Promise<void> {
    const win = this.#wins.get(key);
    if (!win || win.closing) return;
    if (location === null) {
      await this.#send(win, "Emulation.clearGeolocationOverride").catch(this.#tolerated);
      return;
    }
    await this.#send(win, "Emulation.setGeolocationOverride", {
      latitude: location.latitude,
      longitude: location.longitude,
      accuracy: location.accuracyMeters ?? 50,
    });
  }

  async closeWindow(key: string): Promise<void> {
    const win = this.#wins.get(key);
    if (!win) return;
    win.closing = true;
    this.#wins.delete(key);
    this.#byTab.delete(win.tabId);
    this.#wakeNetQuiet(win);
    this.#wakeInterceptedDownloads(win);
    win.onInterceptedDownload.clear();
    this.#stopScreencast(win);
    await this.#dropInspection(win, true);
    win.downloadsFromPage.clear();
    win.downloadHints = [];
    for (const wake of win.onDialog) wake();
    win.onDialog.clear();
    if (win.dialog) {
      await this.#guard("close window", () =>
        this.#send(win, "Page.handleJavaScriptDialog", { accept: false }).catch(this.#tolerated),
      ).catch(this.#tolerated);
    }
    await this.#guard("close window", () => this.#opts.source.close(win.tabId).catch(this.#tolerated)).catch(
      () => undefined,
    );
  }

  hasWindow(key: string): boolean {
    const win = this.#wins.get(key);
    return !!win && !win.closing;
  }

  async #collectFrames(win: WindowState): Promise<{ mainFrameId?: string; frames: FrameDesc[] }> {
    const frames = new Map<string, FrameDesc>();
    let mainFrameId: string | undefined;
    const visit = (tree: unknown, sessionId?: string): void => {
      if (!tree || typeof tree !== "object") return;
      const frameTree = tree as {
        frame?: { id?: string; parentId?: string; loaderId?: string; url?: string };
        childFrames?: unknown[];
      };
      const frame = frameTree.frame;
      if (frame?.id) {
        const desc: FrameDesc = {
          frameId: frame.id,
          ...(frame.parentId ? { parentFrameId: frame.parentId } : {}),
          loaderId: frame.loaderId ?? frame.id,
          url: typeof frame.url === "string" ? frame.url : "",
          ...(sessionId ? { sessionId } : {}),
        };
        const existing = frames.get(frame.id);
        if (!existing || sessionId) frames.set(frame.id, desc);
        if (!frame.parentId && sessionId === undefined) mainFrameId = frame.id;
      }
      for (const child of frameTree.childFrames ?? []) visit(child, sessionId);
    };
    const root = (await within(this.#send(win, "Page.getFrameTree").catch(this.#tolerated), this.#opts.guardMs)) as
      | { frameTree?: unknown }
      | undefined;
    if (root?.frameTree) visit(root.frameTree);
    const trees = await Promise.all(
      [...win.childSessions]
        .filter(([, info]) => !info.type || info.type === "iframe")
        .map(async ([sessionId]) => ({
          sessionId,
          tree: (await within(
            this.#send(win, "Page.getFrameTree", {}, sessionId).catch(this.#tolerated),
            FRAME_TREE_MS,
          )) as { frameTree?: unknown } | undefined,
        })),
    );
    for (const { sessionId, tree } of trees) if (tree?.frameTree) visit(tree.frameTree, sessionId);
    return { mainFrameId, frames: [...frames.values()] };
  }

  #framePrefix(win: WindowState, frameId: string, main: boolean): string {
    if (main) return "";
    let prefix = win.framePrefixes.get(frameId);
    if (!prefix) {
      prefix = `f${++win.nextFramePrefix}`;
      win.framePrefixes.set(frameId, prefix);
    }
    return prefix;
  }

  async #refreshDocs(win: WindowState): Promise<FrameDoc[]> {
    let addressSeq = win.addressSeq;
    let listedGeneration = win.docGeneration;
    let collected = await this.#collectFrames(win);
    // The page navigated while its frames were being listed: that list is of the page before.
    for (let again = 0; again < 2 && win.docGeneration !== listedGeneration && !win.closing; again++) {
      addressSeq = win.addressSeq;
      listedGeneration = win.docGeneration;
      collected = await this.#collectFrames(win);
    }
    const { mainFrameId, frames } = collected;
    if (!mainFrameId) return [...win.docs.values()];
    if (win.mainFrameId && win.mainFrameId !== mainFrameId) win.docs.clear();
    win.mainFrameId = mainFrameId;
    const mainDesc = frames.find((f) => f.frameId === mainFrameId);
    if (!mainDesc) return [...win.docs.values()];
    const currentMain = win.docs.get(mainFrameId);
    if (!currentMain || currentMain.loaderId !== mainDesc.loaderId) {
      // A main-frame navigation retires every generation in the window (ADR 0023).
      if (currentMain) win.docs.clear();
    }
    if (!win.docs.has(mainFrameId) || win.docs.get(mainFrameId)?.loaderId !== mainDesc.loaderId) {
      const generation = ++win.nextGeneration;
      win.docs.set(mainFrameId, {
        frameId: mainFrameId,
        loaderId: mainDesc.loaderId,
        url: mainDesc.url,
        prefix: "",
        generation,
        backendByRef: new Map(),
        refByBackend: new Map(),
        nextRef: 1,
        meta: new Map(),
      });
    } else {
      const doc = win.docs.get(mainFrameId)!;
      doc.url = mainDesc.url;
    }
    const present = new Set<string>([mainFrameId]);
    const mainDoc = win.docs.get(mainFrameId)!;
    for (const desc of frames) {
      if (desc.frameId === mainFrameId) continue;
      present.add(desc.frameId);
      const existing = win.docs.get(desc.frameId);
      if (
        !existing ||
        existing.loaderId !== desc.loaderId ||
        existing.sessionId !== desc.sessionId ||
        existing.parentFrameId !== desc.parentFrameId
      ) {
        if (existing) {
          // An iframe navigation retires only the generations of the documents it replaces.
          win.docs.delete(desc.frameId);
        }
        const generation = ++win.nextGeneration;
        win.docs.set(desc.frameId, {
          frameId: desc.frameId,
          ...(desc.parentFrameId ? { parentFrameId: desc.parentFrameId } : {}),
          ...(desc.sessionId ? { sessionId: desc.sessionId } : {}),
          loaderId: desc.loaderId,
          url: desc.url,
          prefix: this.#framePrefix(win, desc.frameId, false),
          generation,
          backendByRef: new Map(),
          refByBackend: new Map(),
          nextRef: 1,
          meta: new Map(),
        });
      } else {
        existing.url = desc.url;
        existing.parentFrameId = desc.parentFrameId;
        existing.sessionId = desc.sessionId;
      }
    }
    for (const frameId of [...win.docs.keys()]) {
      if (!present.has(frameId) && frameId !== mainDoc.frameId) win.docs.delete(frameId);
    }
    if (mainDesc.url && win.addressSeq === addressSeq) win.url = mainDesc.url;
    return [...win.docs.values()];
  }

  #docSignature(win: WindowState): string {
    return [...win.docs.values()]
      .map((d) => `${d.frameId}:${d.generation}:${d.loaderId}:${d.sessionId ?? ""}`)
      .sort()
      .join("|");
  }

  #mainDoc(win: WindowState): FrameDoc | undefined {
    const main = win.docs.get(win.mainFrameId);
    if (main) return main;
    return [...win.docs.values()].find((doc) => !doc.parentFrameId);
  }

  // ---- guards and helpers ------------------------------------------------------------------------------------------------

  async #guard<T>(
    what: string,
    fn: (beat: () => void) => Promise<T>,
    ms = this.#opts.guardMs,
    onTimeout?: () => void,
  ): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    let settled = false;
    let rejectTimeout!: (error: Error) => void;
    const timedOut = new Promise<never>((_, reject) => {
      rejectTimeout = reject;
    });
    const fire = () => {
      if (settled) return;
      onTimeout?.();
      rejectTimeout(
        new Error(`The browser did not answer (${what}). Try again, or open the page again with browser_open.`),
      );
    };
    const beat = () => {
      if (settled) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(fire, ms);
    };
    beat();
    try {
      const p = fn(beat);
      p.catch(() => undefined);
      return await Promise.race([p, timedOut]);
    } finally {
      settled = true;
      if (timer) clearTimeout(timer);
    }
  }

  #fail(what: string, error: unknown): Error {
    const text = first(error);
    return new Error(`Could not ${what}: ${text}`);
  }

  async #openWorld(win: WindowState, doc: FrameDoc): Promise<IsolatedWorld> {
    const worldName = `rei-${randomBytes(8).toString("hex")}`;
    const result = (await this.#send(
      win,
      "Page.createIsolatedWorld",
      { frameId: doc.frameId, worldName, grantUniveralAccess: false },
      doc.sessionId,
    )) as { executionContextId?: number };
    if (typeof result?.executionContextId !== "number") throw new Error("The page has no script context.");
    return { contextId: result.executionContextId, sessionId: doc.sessionId, frameId: doc.frameId };
  }

  async #evalWorld<T = unknown>(
    win: WindowState,
    doc: FrameDoc,
    world: IsolatedWorld,
    expression: string,
    options: { awaitPromise?: boolean } = {},
  ): Promise<T> {
    const result = (await this.#send(
      win,
      "Runtime.evaluate",
      {
        expression,
        contextId: world.contextId,
        returnByValue: true,
        awaitPromise: options.awaitPromise ?? false,
        userGesture: true,
      },
      doc.sessionId,
    )) as {
      result?: { value?: unknown };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "The page script failed.",
      );
    }
    return result.result?.value as T;
  }

  async #worldEval<T>(
    win: WindowState,
    doc: FrameDoc,
    expression: string,
    options: { awaitPromise?: boolean } = {},
  ): Promise<T> {
    const world = await this.#openWorld(win, doc);
    return this.#evalWorld<T>(win, doc, world, expression, options);
  }

  async #callOn(
    win: WindowState,
    doc: FrameDoc,
    world: IsolatedWorld,
    backendNodeId: number,
    functionDeclaration: string,
    args: unknown[] = [],
  ): Promise<unknown> {
    const resolved = (await this.#send(
      win,
      "DOM.resolveNode",
      { backendNodeId, executionContextId: world.contextId },
      doc.sessionId,
    )) as { object?: { objectId?: string } };
    const objectId = resolved.object?.objectId;
    if (!objectId) throw new Error("No node with given id found");
    const result = (await this.#send(
      win,
      "Runtime.callFunctionOn",
      {
        objectId,
        functionDeclaration,
        arguments: args.map((value) => ({ value })),
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      },
      doc.sessionId,
    )) as {
      result?: { value?: unknown };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "The page script failed.",
      );
    }
    return result.result?.value;
  }

  /** Calls a main-world bridge installed on the page (picker hooks and their active flag). */
  async #evalMain<T>(win: WindowState, expression: string, options: { awaitPromise?: boolean } = {}): Promise<T> {
    const result = (await this.#send(win, "Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: options.awaitPromise ?? false,
      userGesture: true,
    })) as {
      result?: { value?: unknown };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "The page script failed.",
      );
    }
    return result.result?.value as T;
  }

  async #withFocus<T>(win: WindowState, fn: () => Promise<T>): Promise<T> {
    await this.#send(win, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(this.#tolerated);
    try {
      return await fn();
    } finally {
      // Give the renderer a frame to process the input event (and its page handlers) before focus emulation is lifted.
      await this.#afterPaint(win);
      await this.#send(win, "Emulation.setFocusEmulationEnabled", { enabled: false }).catch(this.#tolerated);
      this.#nudgeScreencast(win);
    }
  }

  #humanInput(): boolean {
    return this.#opts.humanInput?.() === true;
  }

  #aborted(win: WindowState, signal: AbortSignal): boolean {
    return signal.aborted || win.closing || this.#wins.get(win.key) !== win;
  }

  #throwIfAborted(win: WindowState, signal: AbortSignal): void {
    if (this.#aborted(win, signal)) throw new Error("The action was cancelled.");
  }

  // ---- navigation guard and downloads -------------------------------------------------------------------------------------

  #fetchPatterns(
    win: WindowState,
    guard: boolean,
  ): { resourceType: "Document"; requestStage: "Request" | "Response" }[] {
    return fetchInterceptPatterns({ guard, device: true, dialogMode: win.dialogMode });
  }

  async #updateFetchSession(win: WindowState, sessionId: string): Promise<void> {
    const patterns = this.#fetchPatterns(win, false);
    const key = patterns.length > 0 ? JSON.stringify(patterns) : "";
    if (win.fetchKeys.get(sessionId) === key) return;
    win.fetchKeys.set(sessionId, key);
    try {
      if (patterns.length > 0) await this.#send(win, "Fetch.enable", { patterns }, sessionId);
      else await this.#send(win, "Fetch.disable", {}, sessionId);
    } catch (error) {
      if (win.fetchKeys.get(sessionId) === key) win.fetchKeys.delete(sessionId);
      this.#opts.log.warn("browser.guard_failed", classifyError(error));
    }
  }

  async #updateFetch(win: WindowState): Promise<void> {
    const patterns = this.#fetchPatterns(win, win.guard !== null);
    const key = patterns.length > 0 ? JSON.stringify(patterns) : "";
    if (win.fetchKey !== key) {
      win.fetchKey = key;
      try {
        if (patterns.length > 0) await this.#send(win, "Fetch.enable", { patterns });
        else await this.#send(win, "Fetch.disable");
      } catch (error) {
        if (win.fetchKey === key) win.fetchKey = "";
        this.#opts.log.warn("browser.guard_failed", classifyError(error));
      }
    }
    for (const sessionId of win.childSessions.keys()) void this.#updateFetchSession(win, sessionId);
  }

  async #continueResponse(win: WindowState, requestId: string, sessionId?: string): Promise<void> {
    try {
      await this.#send(win, "Fetch.continueResponse", { requestId }, sessionId);
    } catch {
      await this.#send(win, "Fetch.continueRequest", { requestId }, sessionId).catch(this.#tolerated);
    }
  }

  async #onPaused(win: WindowState, e: FetchPausedEvent, sessionId?: string): Promise<void> {
    if (isFetchResponsePause(e)) {
      await this.#onPausedResponse(win, e, sessionId);
      return;
    }
    // Main-frame navigation guard; embedded subframe documents (same-process or OOPIF) continue.
    if (sessionId !== undefined || isSubframeRequest(e.frameId, win.mainFrameId)) {
      await this.#send(win, "Fetch.continueRequest", { requestId: e.requestId }, sessionId).catch(this.#tolerated);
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
      if (allowed) await this.#send(win, "Fetch.continueRequest", { requestId: e.requestId });
      else {
        await this.#send(win, "Fetch.failRequest", { requestId: e.requestId, errorReason: "BlockedByClient" });
        this.#emit({ type: "blocked", key: win.key, host });
      }
    } catch {
      // the request ended by itself
    }
  }

  #noteDownloadHint(win: WindowState, hint: DownloadHint): void {
    const now = Date.now();
    win.downloadHints = win.downloadHints.filter((item) => now - item.at < DOWNLOAD_HINT_TTL_MS);
    win.downloadHints.push({ ...hint, at: now });
    if (win.downloadHints.length > 10) win.downloadHints.splice(0, win.downloadHints.length - 10);
  }

  #findDownloadHint(win: WindowState, url: string): DownloadHint | undefined {
    const now = Date.now();
    win.downloadHints = win.downloadHints.filter((item) => now - item.at < DOWNLOAD_HINT_TTL_MS);
    const withoutHash = (value: string): string => value.split("#")[0] ?? value;
    return win.downloadHints.find((hint) => hint.url === url || withoutHash(hint.url) === withoutHash(url));
  }

  #removeDownloadHint(win: WindowState, hint: DownloadHint): void {
    win.downloadHints = win.downloadHints.filter((item) => item !== hint);
  }

  async #onPausedResponse(win: WindowState, e: FetchPausedEvent, sessionId?: string): Promise<void> {
    const headers = new Map<string, string>();
    for (const header of e.responseHeaders ?? []) headers.set(header.name.toLowerCase(), header.value);
    if (e.responseErrorReason !== undefined) {
      const hint = this.#findDownloadHint(win, e.request.url);
      if (hint) this.#removeDownloadHint(win, hint);
      await this.#continueResponse(win, e.requestId, sessionId);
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
      await this.#continueResponse(win, e.requestId, sessionId);
      return;
    }
    const disposition = headers.get("content-disposition") ?? "";
    const contentType = headers.get("content-type") ?? "";
    const hint = this.#findDownloadHint(win, e.request.url);
    const matched =
      isAttachmentDisposition(disposition) || isDownloadableContentType(contentType) || hint !== undefined;
    if (!matched || !this.#pageDownloadCanStart(win)) {
      if (hint) this.#removeDownloadHint(win, hint);
      await this.#continueResponse(win, e.requestId, sessionId);
      // An answer without content leaves the page where it is: a click that waits for a new page is done.
      if (isNoContent(status) && sessionId === undefined && !isSubframeRequest(e.frameId, win.mainFrameId))
        this.#wakeInterceptedDownloads(win);
      return;
    }
    if (hint) this.#removeDownloadHint(win, hint);
    const name = sanitizeDownloadName(
      filenameFromDisposition(disposition) || hint?.name || downloadNameFromUrl(e.request.url) || "download",
    );
    const mediaType = contentType.split(";")[0]?.trim().toLowerCase() || "application/octet-stream";
    if (!isDownloadableResponseStatus(status)) {
      await this.#send(win, "Fetch.failRequest", { requestId: e.requestId, errorReason: "Aborted" }, sessionId).catch(
        () => undefined,
      );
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
    const captured = await readPausedResponse(
      { send: (method, params) => this.#send(win, method, params, sessionId) },
      e.requestId,
      limit,
    );
    if (!captured.ok) {
      if ("limit" in captured) {
        await this.#send(win, "Fetch.failRequest", { requestId: e.requestId, errorReason: "Aborted" }, sessionId).catch(
          () => undefined,
        );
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
        await this.#send(win, "Fetch.failRequest", { requestId: e.requestId, errorReason: "Aborted" }, sessionId).catch(
          () => undefined,
        );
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
        await this.#continueResponse(win, e.requestId, sessionId);
      }
      return;
    }
    await this.#send(win, "Fetch.failRequest", { requestId: e.requestId, errorReason: "Aborted" }, sessionId).catch(
      () => undefined,
    );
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

  // ---- dialogs and choosers ---------------------------------------------------------------------------------------------

  async #onDialog(win: WindowState, params: Record<string, unknown>): Promise<void> {
    const kind = (typeof params.type === "string" ? params.type : "alert") as DialogKind;
    const message = typeof params.message === "string" ? params.message : "";
    if (win.dialogMode === "auto") {
      const accepted = kind === "alert" || kind === "beforeunload";
      await this.#send(win, "Page.handleJavaScriptDialog", { accept: accepted }).catch(this.#tolerated);
      this.#emit({ type: "dialog", key: win.key, kind, message, defaultPrompt: null, handled: true, accepted });
      return;
    }
    win.dialog = {
      kind,
      message,
      defaultPrompt: kind === "prompt" && typeof params.defaultPrompt === "string" ? params.defaultPrompt : null,
    };
    for (const wake of win.onDialog) wake();
    this.#emit({
      type: "dialog",
      key: win.key,
      kind,
      message,
      defaultPrompt: win.dialog.defaultPrompt,
      handled: false,
      accepted: false,
    });
  }

  #onFileChooserOpened(win: WindowState, params: Record<string, unknown>): void {
    const backendNodeId = typeof params.backendNodeId === "number" ? params.backendNodeId : undefined;
    if (backendNodeId === undefined) return;
    const opened: FileChooserOpened = {
      backendNodeId,
      ...(typeof params.frameId === "string" ? { frameId: params.frameId } : {}),
    };
    if (win.uploadChooser?.(opened)) return;
    if (win.dialogMode === "ask") return;
    this.#emit({
      type: "note",
      key: win.key,
      text: "The page asked for a file. Use browser_upload with the file input or upload button ref.",
    });
  }

  async #onScreencastFrame(win: WindowState, params: Record<string, unknown>): Promise<void> {
    const state = win.screencast;
    if (!state) return;
    if (typeof params.sessionId === "number") {
      void this.#send(win, "Page.screencastFrameAck", { sessionId: params.sessionId }, undefined, {
        background: true,
      }).catch(this.#tolerated);
    }
    // During fallback captureScreenshot, Chrome temporarily emits transient (sometimes pre-paint) screencast frames.
    if (state.capturing) return;
    state.frames++;
    state.lastCapturedData = undefined;
    state.unchanged = 0;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    this.#noteViewport(win, state);
    if (typeof params.data === "string" && params.data.length > 0) {
      state.onFrame(Buffer.from(params.data, "base64"));
    }
  }

  #onScreencastVisibilityChanged(win: WindowState, params: Record<string, unknown>): void {
    const state = win.screencast;
    if (!state || typeof params.visible !== "boolean") return;
    state.visible = params.visible;
    if (params.visible) {
      // Ignore the transient visible:true Chrome emits while our own captureScreenshot runs.
      if (!state.capturing) {
        this.#clearScreencastPoll(state);
        state.captureAgain = false;
        state.unchanged = 0;
        state.lastCapturedData = undefined;
      }
      return;
    }
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    if (state.capturing) return;
    const delay =
      state.frames === 0
        ? 0
        : state.captureAgain
          ? Math.min(SCREENCAST_NUDGE_MS, this.#opts.screencastPollMs)
          : this.#hiddenPollDelay(state);
    this.#scheduleScreencastPoll(win, state, delay);
  }

  #hiddenPollDelay(state: ScreencastState): number {
    return state.unchanged >= 2 ? this.#opts.screencastPollMs * 2 : this.#opts.screencastPollMs;
  }

  #clearScreencastPoll(state: ScreencastState): void {
    if (state.pollTimer) clearTimeout(state.pollTimer);
    state.pollTimer = undefined;
    state.pollAt = undefined;
  }

  #scheduleScreencastPoll(win: WindowState, state: ScreencastState, delayMs: number): void {
    if (win.screencast !== state || win.closing || state.capturing) return;
    const clamped = Math.max(0, delayMs);
    const dueAt = Date.now() + clamped;
    if (state.pollTimer && state.pollAt !== undefined && state.pollAt <= dueAt) return;
    this.#clearScreencastPoll(state);
    state.pollAt = dueAt;
    state.pollTimer = setTimeout(() => {
      state.pollTimer = undefined;
      state.pollAt = undefined;
      void this.#captureScreencastFrame(win, state);
    }, clamped);
    state.pollTimer.unref?.();
  }

  #nudgeScreencast(win: WindowState): void {
    const state = win.screencast;
    if (!state || win.closing) return;
    if (state.visible !== false && !state.capturing) return;
    state.unchanged = 0;
    if (state.capturing) {
      state.captureAgain = true;
      return;
    }
    this.#scheduleScreencastPoll(win, state, Math.min(SCREENCAST_NUDGE_MS, this.#opts.screencastPollMs));
  }

  async #captureScreencastFrame(win: WindowState, state: ScreencastState): Promise<void> {
    if (win.screencast !== state || win.closing || state.capturing) return;
    this.#clearScreencastPoll(state);
    state.capturing = true;
    state.captureAgain = false;
    let failed = false;
    try {
      const result = (await within(
        this.#send(
          win,
          "Page.captureScreenshot",
          { format: "jpeg", quality: 60, fromSurface: true, optimizeForSpeed: true },
          undefined,
          { background: true },
        ),
        SCREENCAST_CAPTURE_TIMEOUT_MS,
      )) as { data?: string } | undefined;
      const data = typeof result?.data === "string" && result.data.length > 0 ? result.data : undefined;
      if (win.screencast === state && !win.closing && data) {
        if (data !== state.lastCapturedData) {
          state.lastCapturedData = data;
          state.unchanged = 0;
          state.frames++;
          this.#noteViewport(win, state);
          state.onFrame(Buffer.from(data, "base64"));
        } else {
          state.unchanged++;
        }
      }
    } catch {
      failed = true;
    } finally {
      state.capturing = false;
      if (win.screencast === state && !win.closing && state.visible === false) {
        const delay = failed
          ? this.#opts.screencastPollMs
          : state.captureAgain
            ? Math.min(SCREENCAST_NUDGE_MS, this.#opts.screencastPollMs)
            : this.#hiddenPollDelay(state);
        this.#scheduleScreencastPoll(win, state, delay);
      }
    }
  }

  #noteViewport(win: WindowState, state: ScreencastState): void {
    void within(
      this.#send(win, "Page.getLayoutMetrics", undefined, undefined, { background: true }).then((metrics) => {
        const m = metrics as {
          cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
          layoutViewport?: { clientWidth?: number; clientHeight?: number };
        };
        const viewport = m.cssLayoutViewport ?? m.layoutViewport;
        const width = viewport?.clientWidth;
        const height = viewport?.clientHeight;
        if (typeof width !== "number" || typeof height !== "number") return;
        if (win.screencast !== state || (state.viewport?.width === width && state.viewport.height === height)) return;
        if (state.viewport) this.#emit({ type: "viewport", key: win.key, width, height });
        state.viewport = { width, height };
      }),
      2_000,
    ).catch(this.#tolerated);
  }

  #stopScreencast(win: WindowState): void {
    const state = win.screencast;
    if (!state) return;
    if (state.timer) clearTimeout(state.timer);
    state.timer = undefined;
    this.#clearScreencastPoll(state);
    win.screencast = undefined;
  }

  // ---- snapshot and refs -------------------------------------------------------------------------------------------------

  #assignRef(doc: FrameDoc, backendNodeId: number): string {
    let ref = doc.refByBackend.get(backendNodeId);
    if (!ref) {
      ref = `e${doc.nextRef++}`;
      doc.refByBackend.set(backendNodeId, ref);
      doc.backendByRef.set(ref, backendNodeId);
    }
    return `${doc.prefix}${ref}`;
  }

  async #mapLimit<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
    let next = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (;;) {
        const index = next++;
        if (index >= items.length) return;
        await fn(items[index]!);
      }
    });
    await Promise.all(workers);
  }

  async #snapshotMeta(
    win: WindowState,
    doc: FrameDoc,
    world: IsolatedWorld,
    backendNodeId: number,
    includeBoxes: boolean,
  ): Promise<ElementMeta | undefined> {
    const cached = doc.meta.get(backendNodeId);
    if (cached && !includeBoxes) return cached;
    try {
      const info = (await this.#callOn(
        win,
        doc,
        world,
        backendNodeId,
        `function(includeBoxes) {
          const el = this;
          if (!el || el.nodeType !== 1) return null;
          const style = getComputedStyle(el);
          const rect = includeBoxes ? el.getBoundingClientRect() : null;
          return {
            tag: el.tagName.toLowerCase(),
            cursor: style.cursor,
            href: typeof el.getAttribute === "function" ? el.getAttribute("href") : null,
            ...(rect ? {
              rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
              contentX: rect.x + (el.clientLeft || 0),
              contentY: rect.y + (el.clientTop || 0),
            } : {}),
          };
        }`,
        [includeBoxes],
      )) as ElementMeta | null;
      if (!info) return undefined;
      const persistent: ElementMeta = { ...cached, ...info };
      delete persistent.rect;
      delete persistent.contentX;
      delete persistent.contentY;
      doc.meta.set(backendNodeId, persistent);
      if (!includeBoxes) return persistent;
      return {
        ...persistent,
        ...(info.rect ? { rect: info.rect, contentX: info.contentX, contentY: info.contentY } : {}),
      };
    } catch {
      return cached;
    }
  }

  #domSnapshotString(strings: string[], value: unknown): string | undefined {
    if (typeof value === "number") return strings[value];
    if (typeof value === "string") {
      if (value !== "" && /^\d+$/.test(value) && strings[Number(value)] !== undefined) return strings[Number(value)];
      return value;
    }
    return undefined;
  }

  #domSnapshotBounds(layout: DomSnapshotDocument["layout"], index: number): number[] | undefined {
    const bounds = layout?.bounds;
    if (!Array.isArray(bounds) || bounds.length === 0) return undefined;
    if (typeof bounds[0] === "number") {
      const flat = bounds as number[];
      const start = index * 4;
      if (flat.length < start + 4) return undefined;
      return flat.slice(start, start + 4);
    }
    const row = (bounds as number[][])[index];
    if (!Array.isArray(row) || row.length < 4) return undefined;
    return row.slice(0, 4).map(Number);
  }

  /** One DOMSnapshot.captureSnapshot per target session gives cursor, href and (when annotating) bounds for every node. */
  async #domSnapshotMeta(
    win: WindowState,
    docs: FrameDoc[],
    includeBoxes: boolean,
  ): Promise<Map<string, Map<number, ElementMeta>>> {
    const result = new Map<string, Map<number, ElementMeta>>();
    const sessions = new Map<string, FrameDoc[]>();
    for (const doc of docs) {
      const key = doc.sessionId ?? "";
      const list = sessions.get(key) ?? [];
      list.push(doc);
      sessions.set(key, list);
    }
    for (const [key, sessionDocs] of sessions) {
      const sessionId = key === "" ? undefined : key;
      let snapshot: DomSnapshotResult | undefined;
      try {
        snapshot = (await this.#send(
          win,
          "DOMSnapshot.captureSnapshot",
          { computedStyles: ["cursor"], includeDOMRects: includeBoxes },
          sessionId,
        )) as DomSnapshotResult;
      } catch {
        continue;
      }
      const strings = snapshot?.strings ?? [];
      const documents = snapshot?.documents ?? [];
      if (!Array.isArray(documents) || documents.length === 0) continue;
      for (let di = 0; di < documents.length; di++) {
        const document = documents[di]!;
        const resolved = this.#domSnapshotString(strings, document.frameId);
        const frameId =
          resolved && win.docs.has(resolved)
            ? resolved
            : sessionDocs.length === 1
              ? sessionDocs[0]!.frameId
              : sessionDocs[di]?.frameId;
        if (!frameId || !win.docs.has(frameId)) continue;
        const backendIds = document.nodes?.backendNodeId ?? [];
        const attributes = document.nodes?.attributes ?? [];
        const layout = document.layout;
        const nodeIndexes = layout?.nodeIndex ?? [];
        const scrollX = typeof document.scrollOffsetX === "number" ? document.scrollOffsetX : 0;
        const scrollY = typeof document.scrollOffsetY === "number" ? document.scrollOffsetY : 0;
        const map = new Map<number, ElementMeta>();
        for (let i = 0; i < nodeIndexes.length; i++) {
          const nodeIndex = nodeIndexes[i];
          if (nodeIndex === undefined) continue;
          const backendNodeId = backendIds[nodeIndex];
          if (typeof backendNodeId !== "number") continue;
          const meta: ElementMeta = { href: null };
          const styles = layout?.styles?.[i];
          if (Array.isArray(styles) && styles.length > 0) {
            const cursor = this.#domSnapshotString(strings, styles[0]);
            if (cursor !== undefined) meta.cursor = cursor;
          }
          const attrs = attributes[nodeIndex] ?? [];
          for (let j = 0; j + 1 < attrs.length; j += 2) {
            if (this.#domSnapshotString(strings, attrs[j]) === "href") {
              meta.href = this.#domSnapshotString(strings, attrs[j + 1]) ?? null;
              break;
            }
          }
          if (includeBoxes) {
            const bounds = this.#domSnapshotBounds(layout, i);
            if (bounds?.every((value) => Number.isFinite(value))) {
              const rect = {
                x: bounds[0]! - scrollX,
                y: bounds[1]! - scrollY,
                width: bounds[2]!,
                height: bounds[3]!,
              };
              meta.rect = rect;
              meta.contentX = rect.x;
              meta.contentY = rect.y;
            }
          }
          map.set(backendNodeId, meta);
        }
        result.set(frameId, map);
      }
    }
    return result;
  }

  async #renderSnapshot(win: WindowState, includeBoxes: boolean): Promise<SnapshotResult | undefined> {
    const docs = [...win.docs.values()];
    if (!docs.length) return undefined;
    const main = this.#mainDoc(win);
    if (!main) return undefined;
    const trees = new Map<string, { nodes: Map<string, AxNode>; root?: AxNode; byBackend: Map<number, AxNode> }>();
    for (const doc of docs) {
      doc.iframeChildren = new Map();
      try {
        const result = (await this.#send(
          win,
          "Accessibility.getFullAXTree",
          { frameId: doc.frameId },
          doc.sessionId,
        )) as { nodes?: AxNode[] };
        const nodes = new Map<string, AxNode>();
        const byBackend = new Map<number, AxNode>();
        let root: AxNode | undefined;
        let fallbackRoot: AxNode | undefined;
        let first: AxNode | undefined;
        for (const node of result?.nodes ?? []) {
          nodes.set(node.nodeId, node);
          if (node.backendDOMNodeId !== undefined) byBackend.set(node.backendDOMNodeId, node);
          if (!root && node.role?.value === "RootWebArea") root = node;
          if (!fallbackRoot && !node.parentId) fallbackRoot = node;
          if (!first) first = node;
        }
        trees.set(doc.frameId, { nodes, root: root ?? fallbackRoot ?? first, byBackend });
      } catch {
        trees.set(doc.frameId, { nodes: new Map(), byBackend: new Map() });
      }
    }
    const snapshotMetas = await this.#domSnapshotMeta(win, docs, includeBoxes);
    const metas = new Map<string, Map<number, ElementMeta>>();
    for (const doc of docs) {
      const tree = trees.get(doc.frameId);
      const map = new Map<number, ElementMeta>();
      metas.set(doc.frameId, map);
      if (!tree) continue;
      const ids = new Set<number>();
      for (const node of tree.nodes.values()) {
        const rawRole = node.role?.value ?? "";
        if (node.ignored || node.backendDOMNodeId === undefined) continue;
        if (rawRole === "StaticText" || rawRole === "none" || SKIP_ROLES.has(rawRole)) continue;
        ids.add(node.backendDOMNodeId);
      }
      const fresh = snapshotMetas.get(doc.frameId);
      const fallback: number[] = [];
      for (const backendNodeId of ids) {
        const meta = fresh?.get(backendNodeId);
        const cached = doc.meta.get(backendNodeId);
        if (meta) {
          const persistent: ElementMeta = { ...cached, ...meta };
          delete persistent.rect;
          delete persistent.contentX;
          delete persistent.contentY;
          doc.meta.set(backendNodeId, persistent);
          const local: ElementMeta = { ...persistent };
          if (includeBoxes && meta.rect) {
            local.rect = meta.rect;
            local.contentX = meta.contentX;
            local.contentY = meta.contentY;
          }
          map.set(backendNodeId, local);
        } else if (cached && !includeBoxes) {
          map.set(backendNodeId, cached);
        } else {
          fallback.push(backendNodeId);
        }
      }
      if (fallback.length > 0) {
        const world = await this.#openWorld(win, doc).catch(this.#tolerated);
        if (world) {
          await this.#mapLimit(fallback, 8, async (backendNodeId) => {
            const meta = await this.#snapshotMeta(win, doc, world, backendNodeId, includeBoxes);
            if (meta) map.set(backendNodeId, meta);
          });
        }
      }
      for (const [backendNodeId, node] of tree.byBackend) {
        if (!isIframeRole(node.role?.value)) continue;
        let meta = map.get(backendNodeId);
        if (!meta) {
          meta = { ...(doc.meta.get(backendNodeId) ?? {}) };
          map.set(backendNodeId, meta);
        }
        // An iframe element the page took out and put back has a new frame: a remembered id counts only while it is open.
        if (meta.frameId !== undefined && win.docs.has(meta.frameId)) continue;
        try {
          const described = (await this.#send(win, "DOM.describeNode", { backendNodeId }, doc.sessionId)) as {
            node?: { frameId?: string };
          };
          if (typeof described?.node?.frameId === "string") {
            meta.frameId = described.node.frameId;
            const persistent = { ...(doc.meta.get(backendNodeId) ?? {}) };
            delete persistent.rect;
            delete persistent.contentX;
            delete persistent.contentY;
            doc.meta.set(backendNodeId, { ...persistent, frameId: meta.frameId });
          }
        } catch {
          // detached frame
        }
      }
    }
    const iframeParents = new Map<string, { parentDoc: FrameDoc; backendNodeId: number }>();
    for (const doc of docs) {
      for (const node of trees.get(doc.frameId)?.nodes.values() ?? []) {
        if (!isIframeRole(node.role?.value)) continue;
        if (node.backendDOMNodeId === undefined) continue;
        const meta = metas.get(doc.frameId)?.get(node.backendDOMNodeId);
        if (meta?.frameId && win.docs.has(meta.frameId)) {
          if (doc.iframeChildren) doc.iframeChildren.set(node.backendDOMNodeId, meta.frameId);
          const child = win.docs.get(meta.frameId)!;
          child.parentFrameId = doc.frameId;
          child.hostBackendNodeId = node.backendDOMNodeId;
          iframeParents.set(child.frameId, { parentDoc: doc, backendNodeId: node.backendDOMNodeId });
        }
      }
    }
    const prefixes = new Map<string, string>();
    prefixes.set("", `p${main.generation}`);
    for (const doc of docs) {
      if (doc.prefix) prefixes.set(doc.prefix, `p${doc.generation}${doc.prefix}`);
    }
    const labelCandidates: {
      doc: FrameDoc;
      nativeRef: string;
      role: string;
      name: string;
      cursor?: string;
      rect: Rect;
    }[] = [];
    const renderDocRoot = (doc: FrameDoc, depth: number, rendered: Set<string>): string[] => {
      if (rendered.has(doc.frameId)) return [];
      rendered.add(doc.frameId);
      const tree = trees.get(doc.frameId);
      if (!tree?.root) return [];
      const lines: string[] = [];
      for (const childId of tree.root.childIds ?? []) {
        const child = tree.nodes.get(childId);
        if (child) lines.push(...renderNode(doc, child, depth, rendered));
      }
      return lines;
    };
    const renderNode = (doc: FrameDoc, node: AxNode, depth: number, rendered: Set<string>): string[] => {
      const indent = "  ".repeat(depth);
      if (node.ignored) {
        const lines: string[] = [];
        for (const childId of node.childIds ?? []) {
          const child = trees.get(doc.frameId)?.nodes.get(childId);
          if (child) lines.push(...renderNode(doc, child, depth, rendered));
        }
        return lines;
      }
      const rawRole = node.role?.value ?? "";
      if (rawRole === "StaticText") {
        const text = normalizeText(node.name?.value);
        return text ? [`${indent}- text: ${text}`] : [];
      }
      if (rawRole === "InlineTextBox" || rawRole === "ListMarker") return [];
      if (rawRole === "none" || rawRole === "presentation" || rawRole === "MenuListPopup") {
        const lines: string[] = [];
        for (const childId of node.childIds ?? []) {
          const child = trees.get(doc.frameId)?.nodes.get(childId);
          if (child) lines.push(...renderNode(doc, child, depth, rendered));
        }
        return lines;
      }
      if (rawRole === "RootWebArea") return [];
      const role = ROLES[rawRole] ?? rawRole;
      if (SKIP_ROLES.has(rawRole)) return [];
      const name = role === "generic" && rawRole === "LabelText" ? "" : normalizeText(node.name?.value);
      const props = new Map<string, unknown>();
      for (const prop of node.properties ?? []) props.set(prop.name, prop.value?.value);
      const backendNodeId = node.backendDOMNodeId;
      const meta =
        backendNodeId !== undefined
          ? (metas.get(doc.frameId)?.get(backendNodeId) ?? doc.meta.get(backendNodeId))
          : undefined;
      const elementMeta = meta ? ({ ...meta } as ElementMeta & { frameId?: string }) : undefined;
      let childLines: string[] = [];
      const roleIframe = role === "iframe" || isIframeRole(rawRole);
      const childFrameId =
        roleIframe && backendNodeId !== undefined ? doc.iframeChildren?.get(backendNodeId) : undefined;
      if (childFrameId) {
        const childDoc = win.docs.get(childFrameId);
        if (childDoc) childLines = renderDocRoot(childDoc, depth + 1, rendered);
      } else if (role === "link" && elementMeta?.href) {
        childLines.push(`${"  ".repeat(depth + 1)}- /url: ${linkAddress(String(elementMeta.href))}`);
      }
      if (!childFrameId && !(role === "link" && elementMeta?.href)) {
        const skipText = TEXT_CHILD_SKIP_ROLES.has(role) && name !== "";
        for (const childId of node.childIds ?? []) {
          const child = trees.get(doc.frameId)?.nodes.get(childId);
          if (!child) continue;
          if (skipText && (child.role?.value === "StaticText" || child.role?.value === "InlineTextBox")) continue;
          childLines.push(...renderNode(doc, child, depth + 1, rendered));
        }
      }
      const assignable =
        backendNodeId !== undefined && meta && role !== "text" && rawRole !== "option" && rawRole !== "RootWebArea";
      const rawRef = assignable ? this.#assignRef(doc, backendNodeId!) : undefined;
      const attrs: string[] = [];
      if (role === "heading" && props.get("level") !== undefined) attrs.push(`[level=${Number(props.get("level"))}]`);
      if (props.get("checked") === true || props.get("checked") === "true") attrs.push("[checked]");
      if (props.get("selected") === true || props.get("selected") === "true") attrs.push("[selected]");
      if (props.get("expanded") === true || props.get("expanded") === "true") attrs.push("[expanded]");
      if (props.get("focused") === true || props.get("active") === true) attrs.push("[active]");
      if (props.get("disabled") === true || props.get("disabled") === "true") attrs.push("[disabled]");
      if (rawRef) attrs.push(`[ref=${rawRef}]`);
      const cursor = elementMeta?.cursor === "pointer" ? "pointer" : undefined;
      if (cursor) attrs.push("[cursor=pointer]");
      const head = `- ${role}${name ? ` ${quote(name)}` : ""}${attrs.length ? ` ${attrs.join(" ")}` : ""}`;
      if (!name && role === "generic" && !rawRef && childLines.length === 0 && !cursor) return [];
      const line = `${indent}${head}${childLines.length > 0 ? ":" : ""}`;
      if (
        includeBoxes &&
        rawRef &&
        elementMeta?.rect &&
        backendNodeId !== undefined &&
        (ACTIONABLE.has(role) || cursor === "pointer")
      ) {
        labelCandidates.push({
          doc,
          nativeRef: rawRef,
          role,
          name,
          cursor,
          rect: elementMeta.rect,
        });
      }
      return childLines.length > 0 ? [line, ...childLines] : [line];
    };
    const mainLines = renderDocRoot(main, 1, new Set());
    const raw = [`- generic [active]:`, ...mainLines].join("\n");
    const snapshot = { raw, generation: main.generation, prefixes };
    if (!includeBoxes) return { snapshot };
    const viewport = await this.viewport(win.key).catch(() => ({ width: 1280, height: 900 }));
    const labels: { label: ScreenshotLabel; box: Rect }[] = [];
    const offsets = new Map<string, Promise<HumanPoint>>();
    const offsetOf = (doc: FrameDoc): Promise<HumanPoint> => {
      let pending = offsets.get(doc.frameId);
      if (!pending) {
        pending = this.#frameOffset(win, doc).catch(() => ({ x: 0, y: 0 }));
        offsets.set(doc.frameId, pending);
      }
      return pending;
    };
    for (const candidate of labelCandidates) {
      if (labels.length >= 150) break;
      const offset = await offsetOf(candidate.doc);
      const box = {
        x: candidate.rect.x + offset.x,
        y: candidate.rect.y + offset.y,
        width: candidate.rect.width,
        height: candidate.rect.height,
      };
      if (
        !(
          box.width > 0 &&
          box.height > 0 &&
          box.x < viewport.width &&
          box.y < viewport.height &&
          box.x + box.width > 0 &&
          box.y + box.height > 0
        )
      )
        continue;
      const ref = snapshotRef(snapshot, candidate.nativeRef);
      if (!ref) continue;
      labels.push({
        label: { ref, role: candidate.role, name: candidate.name },
        box,
      });
    }
    return { snapshot, labels };
  }

  async #captureSnapshot(win: WindowState, includeBoxes: boolean): Promise<SnapshotResult> {
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.#refreshDocs(win);
      const before = this.#docSignature(win);
      const result = await this.#renderSnapshot(win, includeBoxes);
      await this.#refreshDocs(win);
      const after = this.#docSignature(win);
      if (before === after && result) return result;
    }
    throw new Error("The page changed while reading it. Take a new snapshot.");
  }

  async snapshot(key: string): Promise<BrowserSnapshot> {
    const win = this.#win(key);
    return this.#guard("snapshot", async () => {
      await this.#settleDocument(win);
      return (await this.#captureSnapshot(win, false)).snapshot;
    }).catch((e: unknown) => {
      throw this.#fail("read the page", e);
    });
  }

  async #settleDocument(win: WindowState): Promise<void> {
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
        const doc = this.#mainDoc(win);
        if (doc) {
          await within(
            this.#worldEval(
              win,
              doc,
              `(${DOM_QUIET})(${JSON.stringify({ quietMs: DOM_QUIET_MS, maxMs: remaining })})`,
              {
                awaitPromise: true,
              },
            ).catch(this.#tolerated),
            remaining + 100,
          );
        }
      }
      if (win.docGeneration === generation) {
        win.docSettled = true;
        return;
      }
      if (Date.now() >= deadline) return;
    }
  }

  // ---- refs and actions --------------------------------------------------------------------------------------------------

  async #target(win: WindowState, ref: string): Promise<Target> {
    const parts = REF.exec(ref);
    if (!parts || ref.length > 40) throw new Error("That is not a ref from browser_snapshot.");
    await this.#refreshDocs(win);
    const [, generation, framePrefix, element] = parts;
    const doc = [...win.docs.values()].find((candidate) => `${candidate.generation}` === generation);
    if (!doc) throw new BrowserActionError({ reason: "earlier-page" }, win.url);
    if (doc.prefix !== (framePrefix ?? "")) throw new BrowserActionError({ reason: "stale" }, win.url);
    const backendNodeId = doc.backendByRef.get(element!);
    if (backendNodeId === undefined) throw new BrowserActionError({ reason: "stale" }, win.url);
    return { doc, backendNodeId };
  }

  #elementStateFunction(_arg: { scroll?: boolean }): string {
    return `function(arg) {
      const el = this;
      if (!el || el.nodeType !== 1 || !el.isConnected) return { stale: true };
      if (arg.scroll) {
        const before = el.getBoundingClientRect();
        let clipLeft = 0;
        let clipTop = 0;
        let clipRight = innerWidth;
        let clipBottom = innerHeight;
        let anc = el.parentElement ?? (el.getRootNode && el.getRootNode().host) ?? null;
        while (anc && anc !== document.documentElement && anc !== document.body && anc.nodeType === 1) {
          const cs = getComputedStyle(anc);
          const ox = cs.overflowX;
          const oy = cs.overflowY;
          const clips =
            ox === "auto" ||
            ox === "scroll" ||
            ox === "hidden" ||
            ox === "clip" ||
            oy === "auto" ||
            oy === "scroll" ||
            oy === "hidden" ||
            oy === "clip";
          if (clips) {
            const ar = anc.getBoundingClientRect();
            clipLeft = Math.max(clipLeft, ar.left);
            clipTop = Math.max(clipTop, ar.top);
            clipRight = Math.min(clipRight, ar.right);
            clipBottom = Math.min(clipBottom, ar.bottom);
          }
          anc = anc.parentElement ?? (anc.getRootNode && anc.getRootNode().host) ?? null;
        }
        if (before.top < clipTop || before.left < clipLeft || before.bottom > clipBottom || before.right > clipRight) {
          try { el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); } catch {}
        }
      }
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const tag = el.tagName.toLowerCase();
      const type = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : null;
      const disabled = Boolean(("disabled" in el && el.disabled) || el.getAttribute("aria-disabled") === "true");
      const readOnly = Boolean(("readOnly" in el && el.readOnly) || el.getAttribute("aria-readonly") === "true");
      const nonText = ["button", "submit", "reset", "image", "checkbox", "radio", "range", "color", "file", "hidden"];
      const fillable = tag === "textarea" || (tag === "input" && !nonText.includes(type)) || !!el.isContentEditable;
      const visible = rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden" && style.visibility !== "collapse";
      const consts = ${DESCRIBE};
      const info = consts(el);
      return {
        stale: false,
        tag,
        type,
        role: info ? info.role : tag,
        disabled,
        readOnly,
        editable: info ? info.editable : fillable,
        fillable,
        visible,
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        cursor: style.cursor,
      };
    }`;
  }

  async #elementState(
    win: WindowState,
    doc: FrameDoc,
    world: IsolatedWorld,
    backendNodeId: number,
    options: { scroll?: boolean } = {},
  ): Promise<ElementState> {
    return (await this.#callOn(win, doc, world, backendNodeId, this.#elementStateFunction(options), [
      { scroll: options.scroll === true },
    ])) as ElementState;
  }

  #checkState(win: WindowState, state: ElementState): void {
    if (state.stale) throw new BrowserActionError({ reason: "stale" }, win.url);
    if (!state.visible) throw new BrowserActionError({ reason: "hidden" }, win.url);
    if (state.disabled) throw new BrowserActionError({ reason: "disabled" }, win.url);
  }

  /** Where in its own frame the element can be clicked, or what hides it there. */
  async #covered(win: WindowState, doc: FrameDoc, world: IsolatedWorld, backendNodeId: number): Promise<HitTest> {
    try {
      const result = (await this.#callOn(
        win,
        doc,
        world,
        backendNodeId,
        `function() {
          ${HIT_TEST}
          const rawRects = this.getClientRects ? Array.from(this.getClientRects()) : [];
          const rects = rawRects.filter((r) => r.width > 0 && r.height > 0);
          if (rects.length === 0) rects.push(this.getBoundingClientRect());
          let firstTop = null;
          for (const rect of rects) {
            const x = Math.round(rect.left + rect.width / 2);
            const y = Math.round(rect.top + rect.height / 2);
            const top = pierce(this, x, y);
            if (!top) continue;
            if (contains(this, top) || (top.tagName === "LABEL" && top.control === this)) return { x, y };
            if (!firstTop) firstTop = top;
          }
          return firstTop ? { coveringElement: nameOf(firstTop) } : { offScreen: true };
        }`,
      )) as HitTest | null;
      return result ?? undefined;
    } catch {
      return undefined;
    }
  }

  #hitPoint(win: WindowState, hit: NonNullable<HitTest>): HumanPoint {
    if ("offScreen" in hit) throw new BrowserActionError({ reason: "off-screen" }, win.url);
    if ("coveringElement" in hit)
      throw new BrowserActionError({ reason: "covered", coveringElement: hit.coveringElement }, win.url);
    return { x: hit.x, y: hit.y };
  }

  /**
   * The point of the tab at which the element can be clicked. For an element in an iframe each page around it scrolls the
   * iframe's point into view and is asked what it shows there, so a banner of the outer page counts as covering too.
   */
  async #clickablePoint(
    win: WindowState,
    doc: FrameDoc,
    world: IsolatedWorld,
    backendNodeId: number,
    rect: Rect,
  ): Promise<HumanPoint> {
    const hit = await this.#covered(win, doc, world, backendNodeId);
    let point = hit
      ? this.#hitPoint(win, hit)
      : { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
    for (let inner = doc; inner.parentFrameId; ) {
      const parent = win.docs.get(inner.parentFrameId);
      const host = parent ? await this.#frameHost(win, parent, inner) : undefined;
      if (!parent || host === undefined) throw new BrowserActionError({ reason: "stale" }, win.url);
      const parentWorld = await this.#openWorld(win, parent);
      const through = (await this.#callOn(win, parent, parentWorld, host, THROUGH_FRAME, [
        point.x,
        point.y,
      ])) as NonNullable<HitTest>;
      point = this.#hitPoint(win, through);
      inner = parent;
    }
    // Chromium sends input to an iframe's process by what it last drew: after a scroll that has to be the new place.
    if (doc.parentFrameId) await this.#afterPaint(win);
    return point;
  }

  /** The iframe element that shows a frame, in the page around it. */
  async #frameHost(win: WindowState, parent: FrameDoc, doc: FrameDoc): Promise<number | undefined> {
    if (doc.hostBackendNodeId !== undefined) return doc.hostBackendNodeId;
    const owner = (await this.#send(win, "DOM.getFrameOwner", { frameId: doc.frameId }, parent.sessionId).catch(
      this.#tolerated,
    )) as { backendNodeId?: number } | undefined;
    return owner?.backendNodeId;
  }

  async #frameOffset(win: WindowState, doc: FrameDoc): Promise<HumanPoint> {
    if (!doc.parentFrameId) return { x: 0, y: 0 };
    const parent = win.docs.get(doc.parentFrameId);
    if (!parent) return { x: 0, y: 0 };
    const parentOffset = await this.#frameOffset(win, parent);
    const host = doc.hostBackendNodeId;
    if (host === undefined) return parentOffset;
    const world = await this.#openWorld(win, parent);
    const info = (await this.#callOn(
      win,
      parent,
      world,
      host,
      `function() { ${FRAME_ORIGIN} return frameOrigin(this); }`,
    )) as { x: number; y: number };
    return addPoint(parentOffset, info);
  }

  async #mouseClickAt(win: WindowState, point: HumanPoint): Promise<void> {
    await this.#send(win, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: point.x,
      y: point.y,
      button: "none",
      buttons: 0,
      clickCount: 0,
    });
    await this.#send(win, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: point.x,
      y: point.y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await this.#send(win, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: point.x,
      y: point.y,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
  }

  #action<T>(
    win: WindowState,
    what: string,
    ref: string,
    act: (target: Target, world: IsolatedWorld, signal: AbortSignal, beat: () => void) => Promise<T>,
    options: { focus?: boolean } = {},
  ): Promise<T> {
    const deadline = Date.now() + this.#opts.guardMs;
    const controller = new AbortController();
    return this.#guard(
      what,
      async (beat) => {
        const target = await this.#target(win, ref);
        try {
          if (Date.now() >= deadline) throw new Error("The browser took too long to find the element.");
          this.#acted(win);
          const run = async () => {
            const world = await this.#openWorld(win, target.doc);
            return act(target, world, controller.signal, beat);
          };
          return await (options.focus === false ? run() : this.#withFocus(win, run));
        } catch (error) {
          if (error instanceof BrowserActionError) throw error;
          const failure = actionFailure(error);
          if (failure) {
            if (failure.reason === "options-not-found") failure.labels = [];
            throw new BrowserActionError(failure, win.url);
          }
          throw error;
        } finally {
          this.#nudgeScreencast(win);
        }
      },
      this.#opts.guardMs,
      () => controller.abort(),
    ).catch((error: unknown) => {
      throw error instanceof BrowserActionError ? error : this.#fail(what, error);
    });
  }

  async #settle<T>(win: WindowState, action: () => Promise<T>): Promise<T> {
    const tree = (await within(this.#send(win, "Page.getFrameTree").catch(this.#tolerated), NAV_START_MS)) as
      | { frameTree?: { frame?: { id?: string; loaderId?: string } } }
      | undefined;
    if (!tree?.frameTree?.frame?.id) return action();
    const { id, loaderId } = tree.frameTree.frame;
    const started = Promise.withResolvers<"page" | "same">();
    const content = Promise.withResolvers<void>();
    const load = Promise.withResolvers<void>();
    const intercepted = Promise.withResolvers<void>();
    let nextLoader: string | undefined;
    let mainFrameId = id;
    const offs = [
      this.#listen(win, "Page.frameStartedNavigating", (params, sessionId) => {
        if (sessionId !== undefined) return;
        const p = params as { frameId?: string; loaderId?: string; navigationType?: string };
        if (p.frameId !== id || /sameDocument/i.test(p.navigationType ?? "")) return;
        nextLoader = p.loaderId;
        started.resolve("page");
      }),
      this.#listen(win, "Page.frameNavigated", (params, sessionId) => {
        if (sessionId !== undefined) return;
        const frame = (params as { frame?: { id?: string; parentId?: string; loaderId?: string } }).frame;
        if (!frame || frame.parentId || frame.loaderId === loaderId) return;
        mainFrameId = frame.id ?? mainFrameId;
        nextLoader = frame.loaderId;
        started.resolve("page");
      }),
      this.#listen(win, "Page.navigatedWithinDocument", (params, sessionId) => {
        if (sessionId !== undefined) return;
        const p = params as { frameId?: string };
        if (p.frameId === mainFrameId) started.resolve("same");
      }),
      this.#listen(win, "Page.lifecycleEvent", (params, sessionId) => {
        if (sessionId !== undefined) return;
        const p = params as { frameId?: string; loaderId?: string; name?: string };
        if (p.frameId !== mainFrameId || p.loaderId !== nextLoader) return;
        if (p.name === "DOMContentLoaded" || p.name === "load") content.resolve();
        if (p.name === "load") load.resolve();
      }),
    ];
    const onIntercept = () => intercepted.resolve();
    win.onInterceptedDownload.add(onIntercept);
    try {
      const result = await action();
      const navigation = await within(started.promise, NAV_START_MS);
      if (navigation === "page") {
        const stopped = await Promise.race([
          within(content.promise, NAV_MS).then(() => false),
          intercepted.promise.then(() => true),
        ]);
        if (!stopped) await within(load.promise, SETTLE_LOAD_MS);
      } else if (navigation === "same") {
        await this.#afterPaint(win);
      }
      return result;
    } finally {
      for (const off of offs) off();
      win.onInterceptedDownload.delete(onIntercept);
    }
  }

  async #afterPaint(win: WindowState): Promise<void> {
    const doc = this.#mainDoc(win);
    if (!doc) return;
    await within(
      this.#worldEval(
        win,
        doc,
        `new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))`,
        { awaitPromise: true },
      ).catch(this.#tolerated),
      NAV_START_MS,
    ).catch(this.#tolerated);
  }

  async #movePointerHuman(win: WindowState, target: HumanPoint, signal: AbortSignal): Promise<void> {
    const path = humanPointerPath(win.pointer, target);
    for (let i = 1; i < path.length; i++) {
      this.#throwIfAborted(win, signal);
      const point = path[i]!;
      await this.#send(win, "Input.dispatchMouseEvent", {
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

  async #clickTarget(
    win: WindowState,
    doc: FrameDoc,
    world: IsolatedWorld,
    backendNodeId: number,
    signal: AbortSignal,
    options: { human?: boolean } = {},
  ): Promise<HumanPoint> {
    const state = await this.#elementState(win, doc, world, backendNodeId, { scroll: true });
    this.#checkState(win, state);
    const point = await this.#clickablePoint(win, doc, world, backendNodeId, state.rect!);
    if (options.human) {
      await this.#movePointerHuman(win, point, signal);
      this.#throwIfAborted(win, signal);
      await this.#send(win, "Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: point.x,
        y: point.y,
        button: "left",
        buttons: 1,
        clickCount: 1,
      });
      let released = false;
      try {
        await sleep(humanClickDelay());
        await this.#send(win, "Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: point.x,
          y: point.y,
          button: "left",
          buttons: 0,
          clickCount: 1,
        });
        released = true;
      } finally {
        if (!released)
          await this.#send(win, "Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: point.x,
            y: point.y,
            button: "left",
            buttons: 0,
            clickCount: 1,
          }).catch(this.#tolerated);
      }
      this.#throwIfAborted(win, signal);
    } else {
      await this.#mouseClickAt(win, point);
      win.pointer = point;
    }
    return point;
  }

  async click(key: string, ref: string): Promise<void> {
    const win = this.#win(key);
    await this.#withFocus(win, () =>
      this.#settle(win, () =>
        this.#action(
          win,
          "click that",
          ref,
          (target, world, signal) =>
            this.#clickTarget(win, target.doc, world, target.backendNodeId, signal, {
              human: this.#humanInput(),
            }),
          { focus: false },
        ),
      ),
    );
  }

  #typeCharsFunction(): string {
    return `function() {
      const el = this;
      el.focus();
      if (el.isContentEditable) {
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = window.getSelection();
        if (sel) { sel.removeAllRanges(); sel.addRange(range); }
        return true;
      }
      if (typeof el.select === "function") { try { el.select(); return true; } catch {} }
      if (typeof el.setSelectionRange === "function") {
        try { el.setSelectionRange(0, String(el.value ?? "").length); return true; } catch {}
      }
      return false;
    }`;
  }

  async #selectFieldForTyping(
    win: WindowState,
    doc: FrameDoc,
    world: IsolatedWorld,
    backendNodeId: number,
  ): Promise<void> {
    await this.#send(win, "DOM.focus", { backendNodeId }, doc.sessionId).catch(this.#tolerated);
    await this.#callOn(win, doc, world, backendNodeId, this.#typeCharsFunction());
  }

  async #sendKey(win: WindowState, spec: string): Promise<void> {
    const key = decodeKeySpec(spec);
    const base = {
      modifiers: key.modifiers,
      key: key.key,
      code: key.code,
      ...(key.windowsVirtualKeyCode !== undefined
        ? { windowsVirtualKeyCode: key.windowsVirtualKeyCode, nativeVirtualKeyCode: key.nativeVirtualKeyCode }
        : {}),
      ...(key.command ? { commands: [key.command] } : {}),
    };
    const type = key.text !== undefined ? "keyDown" : "rawKeyDown";
    await this.#send(win, "Input.dispatchKeyEvent", {
      ...base,
      type,
      ...(key.text !== undefined ? { text: key.text, unmodifiedText: key.text } : {}),
    });
    await this.#send(win, "Input.dispatchKeyEvent", {
      modifiers: key.modifiers,
      key: key.key,
      code: key.code,
      ...(key.windowsVirtualKeyCode !== undefined
        ? { windowsVirtualKeyCode: key.windowsVirtualKeyCode, nativeVirtualKeyCode: key.nativeVirtualKeyCode }
        : {}),
      type: "keyUp",
    });
  }

  async #sendChar(win: WindowState, char: string): Promise<void> {
    const normalized = char === "\r" ? "\n" : char;
    if (normalized === "\n" || normalized === "\t" || (normalized.codePointAt(0) ?? 0) > 127) {
      await this.#send(win, "Input.insertText", { text: normalized });
      return;
    }
    let code = "";
    const upper = char.toUpperCase();
    if (/[A-Z]/.test(upper)) code = `Key${upper}`;
    else if (/[0-9]/.test(char)) code = `Digit${char}`;
    else code = char === " " ? "Space" : "";
    const vk = virtualKeyCode(char, code);
    await this.#send(win, "Input.dispatchKeyEvent", {
      type: "keyDown",
      key: char,
      code,
      text: char,
      unmodifiedText: char,
      ...(vk !== undefined ? { windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk } : {}),
    });
    await this.#send(win, "Input.dispatchKeyEvent", {
      type: "keyUp",
      key: char,
      code,
      ...(vk !== undefined ? { windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk } : {}),
    });
  }

  async #insertText(win: WindowState, text: string): Promise<void> {
    await this.#send(win, "Input.insertText", { text });
  }

  #humanText(text: string): string {
    return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  }

  /** Total key cadence pause budget for human typing; round trips are covered by the action watchdog. */
  #humanDelayBudget(): number {
    return 15_000;
  }

  #fitHumanDelays(delays: number[]): number[] {
    const total = delays.reduce((sum, delay) => sum + delay, 0);
    const budget = this.#humanDelayBudget();
    if (total <= budget || total === 0) return delays;
    const scale = budget / total;
    return delays.map((delay) => Math.floor(delay * scale));
  }

  async #typeHuman(
    win: WindowState,
    text: string,
    signal: AbortSignal,
    delays: number[],
    beat: () => void,
  ): Promise<void> {
    const normalized = this.#humanText(text);
    const chars = [...normalized];
    for (const [i, char] of chars.entries()) {
      this.#throwIfAborted(win, signal);
      beat();
      if (char === "\n" || char === "\t") await this.#send(win, "Input.insertText", { text: char });
      else await this.#sendChar(win, char);
      beat();
      if (i < chars.length - 1) {
        const delay = delays[i] ?? 0;
        if (delay > 0) await sleep(delay);
      }
    }
    this.#throwIfAborted(win, signal);
  }

  async type(key: string, ref: string, text: string, submit: boolean, slowly?: SlowTyping): Promise<void> {
    const win = this.#win(key);
    if (slowly && [...text].length > SLOW_TYPE_LIMIT)
      throw new Error(`Slow typing is limited to ${SLOW_TYPE_LIMIT} characters.`);
    const run = () =>
      this.#action(
        win,
        "type there",
        ref,
        async (target, world, signal, beat) => {
          const { doc, backendNodeId } = target;
          const state = await this.#elementState(win, doc, world, backendNodeId, { scroll: true });
          if (state.stale) throw new BrowserActionError({ reason: "stale" }, win.url);
          if (!state.visible) throw new BrowserActionError({ reason: "hidden" }, win.url);
          if (state.disabled) throw new BrowserActionError({ reason: "disabled" }, win.url);
          if (state.readOnly) throw new BrowserActionError({ reason: "read-only" }, win.url);
          if (slowly) return this.#typeSlowly(win, target, world, state, text, submit, slowly, signal, beat);
          if (!state.fillable) throw new BrowserActionError({ reason: "not-fillable" }, win.url);
          const directFormats: Record<string, string> = {
            date: "YYYY-MM-DD",
            time: "HH:MM",
            "datetime-local": "YYYY-MM-DDTHH:MM",
            month: "YYYY-MM",
            week: "YYYY-Www",
          };
          if (state.tag === "input" && state.type && state.type in directFormats) {
            await this.#send(win, "DOM.focus", { backendNodeId }, doc.sessionId);
            const setRes = (await this.#callOn(
              win,
              doc,
              world,
              backendNodeId,
              `function(value) {
                this.value = value;
                if (value !== "" && this.value === "") return { invalid: true };
                this.dispatchEvent(new Event("input", { bubbles: true }));
                this.dispatchEvent(new Event("change", { bubbles: true }));
                return { invalid: false };
              }`,
              [text],
            )) as { invalid?: boolean } | null;
            if (setRes?.invalid) {
              throw new Error(
                `Invalid value for <input type="${state.type}">; expected format ${directFormats[state.type]}.`,
              );
            }
            if (submit) await this.#sendKey(win, "Enter");
            return;
          }
          const human = this.#humanInput();
          if (human) {
            const normalized = this.#humanText(text);
            const chars = [...normalized];
            const delays = humanTypingDelays(normalized);
            const total = delays.reduce((sum, delay) => sum + delay, 0);
            if (chars.length <= 200 && total <= this.#humanDelayBudget()) {
              await this.#selectFieldForTyping(win, doc, world, backendNodeId);
              await this.#sendKey(win, "Delete");
              await this.#typeHuman(win, normalized, signal, delays, beat);
            } else {
              await this.#selectFieldForTyping(win, doc, world, backendNodeId);
              await this.#sendKey(win, "Delete");
              await this.#insertText(win, text);
            }
            if (submit) await this.#sendKey(win, "Enter");
            return;
          }
          await this.#selectFieldForTyping(win, doc, world, backendNodeId);
          await this.#sendKey(win, "Delete");
          await this.#insertText(win, text);
          if (submit) await this.#sendKey(win, "Enter");
        },
        { focus: !submit },
      );
    await (submit ? this.#withFocus(win, () => this.#settle(win, run)) : run());
  }

  async #typeSlowly(
    win: WindowState,
    target: Target,
    world: IsolatedWorld,
    state: ElementState,
    text: string,
    submit: boolean,
    slowly: SlowTyping,
    signal: AbortSignal,
    beat: () => void,
  ): Promise<void> {
    const { doc, backendNodeId } = target;
    let cleared = false;
    if (state.fillable) {
      await this.#selectFieldForTyping(win, doc, world, backendNodeId);
      await this.#sendKey(win, "Delete");
      cleared = true;
    } else {
      await this.#clickTarget(win, doc, world, backendNodeId, signal, { human: false });
    }
    const described = (await this.#callOn(
      win,
      doc,
      world,
      backendNodeId,
      `function() {
        const doc = this.ownerDocument;
        let active = doc.hasFocus() ? doc.activeElement : null;
        while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
        const describe = ${DESCRIBE};
        return { target: describe(this), focused: describe(active) };
      }`,
    )) as { target: ElementInfo | null; focused: ElementInfo | null };
    if (!described.focused || described.focused.role === "iframe" || described.focused.role === "frame") {
      throw new BrowserActionError(
        {
          reason: "field-refused",
          message: "Focus moved to another frame. Take a new snapshot and use that field's ref.",
        },
        win.url,
      );
    }
    const refusal =
      (cleared && described.target ? slowly.refusalForField(described.target) : undefined) ??
      slowly.refusalForField(described.focused);
    if (refusal) throw new BrowserActionError({ reason: "field-refused", message: refusal }, win.url);
    if (this.#humanInput()) {
      const normalized = this.#humanText(text);
      const delays = this.#fitHumanDelays(humanTypingDelays(normalized, { baseMs: 72 }));
      await this.#typeHuman(win, normalized, signal, delays, beat);
      if (submit) await this.#sendKey(win, "Enter");
      return;
    }
    const chars = [...this.#humanText(text)];
    for (const [i, char] of chars.entries()) {
      this.#throwIfAborted(win, signal);
      beat();
      await this.#sendChar(win, char);
      beat();
      if (i < chars.length - 1) await sleep(30);
    }
    if (submit) await this.#sendKey(win, "Enter");
  }

  async select(key: string, ref: string, values: string[]): Promise<void> {
    const win = this.#win(key);
    await this.#action(win, "select that", ref, async (target, world) => {
      const { doc, backendNodeId } = target;
      const state = await this.#elementState(win, doc, world, backendNodeId, { scroll: true });
      this.#checkState(win, state);
      const result = (await this.#callOn(
        win,
        doc,
        world,
        backendNodeId,
        `function(values) {
          const el = this;
          if (!(el instanceof HTMLSelectElement)) return { error: "not-select" };
          const options = Array.from(el.options);
          const labels = options.slice(0, 20).map((o) => String(o.label || o.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 120));
          const matched = [];
          for (const value of values) {
            const want = String(value);
            const option = options.find((o) => o.value === want) ??
              options.find((o) => String(o.label || o.textContent || "").replace(/\\s+/g, " ").trim() === want);
            if (!option) return { error: "options-not-found", labels };
            if (!matched.includes(option)) matched.push(option);
            if (!el.multiple) break;
          }
          el.focus();
          for (const option of options) option.selected = matched.includes(option);
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return { ok: true };
        }`,
        [values],
      )) as { ok?: boolean; error?: string; labels?: string[] };
      if (result?.error === "options-not-found") {
        throw new BrowserActionError({ reason: "options-not-found", labels: result.labels ?? [] }, win.url);
      }
      if (!result?.ok) throw new Error("That is not a select element.");
    });
  }

  async scroll(key: string, scroll: BrowserScroll): Promise<void> {
    const win = this.#win(key);
    await this.#withFocus(win, async () => {
      if ("ref" in scroll) {
        await this.#action(
          win,
          "scroll to that",
          scroll.ref,
          async (target, world) => {
            const { doc, backendNodeId } = target;
            const state = await this.#elementState(win, doc, world, backendNodeId, { scroll: true });
            if (state.stale) throw new BrowserActionError({ reason: "stale" }, win.url);
            await this.#callOn(
              win,
              doc,
              world,
              backendNodeId,
              `function() { try { this.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); } catch {} }`,
            );
          },
          { focus: false },
        );
      } else {
        await this.#guard("scroll", async () => {
          const { width, height } = await this.viewport(key);
          const dy = scroll.direction === "down" ? height : -height;
          for (let page = 0; page < scroll.pages; page++) {
            await this.#send(win, "Input.dispatchMouseEvent", {
              type: "mouseWheel",
              x: width / 2,
              y: height / 2,
              deltaX: 0,
              deltaY: dy,
              button: "none",
              buttons: 0,
              modifiers: 0,
            });
            await sleep(50);
          }
        });
      }
      await this.#afterPaint(win);
    });
  }

  async hover(key: string, ref: string): Promise<void> {
    const win = this.#win(key);
    await this.#action(win, "hover over that", ref, async (target, world, signal) => {
      const { doc, backendNodeId } = target;
      const state = await this.#elementState(win, doc, world, backendNodeId, { scroll: true });
      this.#checkState(win, state);
      const point = await this.#clickablePoint(win, doc, world, backendNodeId, state.rect!);
      if (this.#humanInput()) await this.#movePointerHuman(win, point, signal);
      else {
        await this.#send(win, "Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: point.x,
          y: point.y,
          button: "none",
          buttons: 0,
          clickCount: 0,
        });
        win.pointer = point;
      }
      await this.#afterPaint(win);
    });
  }

  async check(key: string, ref: string, checked: boolean): Promise<boolean> {
    const win = this.#win(key);
    return this.#action(win, checked ? "check that" : "uncheck that", ref, async (target, world, signal) => {
      const { doc, backendNodeId } = target;
      const state = await this.#elementState(win, doc, world, backendNodeId, { scroll: true });
      this.#checkState(win, state);
      const read = async () =>
        (await this.#callOn(win, doc, world, backendNodeId, CHECK_STATE)) as {
          role: string;
          type: string | null;
          checked: boolean;
          attached?: boolean;
        };
      const info = await read();
      if (!checked && (info.role === "radio" || info.type === "radio"))
        throw new BrowserActionError({ reason: "radio-uncheck" }, win.url);
      if (info.role !== "checkbox" && info.role !== "radio" && info.role !== "switch")
        throw new BrowserActionError({ reason: "not-checkable" }, win.url);
      if (info.checked === checked) return true;
      await this.#clickTarget(win, doc, world, backendNodeId, signal, { human: false });
      for (const deadline = Date.now() + CHECK_SETTLE_MS; ; await sleep(50)) {
        // The click loaded another page: the box went with the old one.
        if (win.docs.get(doc.frameId) !== doc) return false;
        let now: Awaited<ReturnType<typeof read>>;
        try {
          now = await read();
        } catch (error) {
          if (win.docs.get(doc.frameId) !== doc) return false;
          throw error;
        }
        if (now.checked === checked && now.attached !== false) return false;
        // The page drew the control anew: its replacement shows the state.
        if (now.attached === false) throw new BrowserActionError({ reason: "stale" }, win.url);
        if (Date.now() >= deadline)
          throw new Error(
            `it is still ${checked ? "unchecked" : "checked"} after the click. The page may have refused the change.`,
          );
      }
    });
  }

  async press(key: string, name: string): Promise<void> {
    const win = this.#win(key);
    this.#acted(win);
    const press = () => this.#guard("press", () => this.#sendKey(win, name));
    await (/^(numpad)?enter$/i.test(name)
      ? this.#withFocus(win, () => this.#settle(win, press))
      : this.#withFocus(win, press)
    ).catch((error: unknown) => {
      throw new Error(`Could not press ${name.slice(0, 40)}: ${first(error)}`);
    });
  }

  async back(key: string): Promise<boolean> {
    const win = this.#win(key);
    this.#acted(win);
    try {
      const history = (await this.#guard("back", () => this.#send(win, "Page.getNavigationHistory"))) as {
        currentIndex: number;
        entries: { id?: number; url?: string }[];
      };
      const previous = history.entries[history.currentIndex - 1];
      if (history.currentIndex <= 0 || previous?.url === "about:blank" || previous?.id === undefined) return false;
      await this.#guard(
        "back",
        () => this.#settle(win, () => this.#send(win, "Page.navigateToHistoryEntry", { entryId: previous.id })),
        NAV_MS + 5_000,
      ).catch((error: unknown) => {
        if (!/Timeout/i.test(first(error))) throw new Error(`Could not go back: ${first(error)}`);
      });
      const info = await this.pageInfo(key);
      win.url = info.url;
      win.title = info.title;
      return true;
    } finally {
      this.#nudgeScreencast(win);
    }
  }

  async goto(key: string, url: string): Promise<PageInfo> {
    const win = this.#win(key);
    this.#acted(win);
    try {
      try {
        const go = () =>
          this.#guard(
            "navigate",
            () =>
              this.#settle(win, async () => {
                const result = (await this.#send(win, "Page.navigate", { url })) as { errorText?: string } | undefined;
                if (typeof result?.errorText === "string" && result.errorText !== "")
                  throw new NavigationFailure(result.errorText);
                return result;
              }),
            NAV_MS + 5_000,
          );
        await go().catch(async (error: unknown) => {
          if (error instanceof NavigationFailure) throw error;
          if (!/interrupted by another navigation/i.test(first(error))) throw error;
          await sleep(300);
          await go();
        });
      } catch (error) {
        if (error instanceof NavigationFailure) {
          const errorText = error.errorText;
          if (
            /ERR_ABORTED/i.test(errorText) &&
            win.lastInterceptedDownloadAt !== undefined &&
            Date.now() - win.lastInterceptedDownloadAt < 15_000
          ) {
            throw new Error(DOWNLOAD_STARTED);
          }
          if (/ERR_BLOCKED_BY_CLIENT/.test(errorText)) throw new Error("That navigation was blocked.");
          if (!/Timeout/i.test(errorText)) throw new Error(`Could not load ${url.slice(0, 200)}: ${errorText}`);
        } else {
          const text = first(error);
          if (/ERR_BLOCKED_BY_CLIENT/.test(text)) throw new Error("That navigation was blocked.");
          if (!/Timeout/i.test(text)) throw new Error(`Could not load ${url.slice(0, 200)}: ${text}`);
          // A slow page is still a page: report what is there.
        }
      }
      const info = await this.pageInfo(key);
      win.url = info.url;
      win.title = info.title;
      return info;
    } finally {
      this.#nudgeScreencast(win);
    }
  }

  async pageInfo(key: string): Promise<PageInfo> {
    const win = this.#win(key);
    const title = await this.#guard("read title", () => this.#readTitle(win), 5_000).catch(() => win.title);
    if (title !== win.title) {
      win.title = title;
    }
    return { url: win.url, title: win.title };
  }

  async viewport(key: string): Promise<Viewport> {
    const win = this.#win(key);
    await this.#refreshDocs(win);
    const doc = this.#mainDoc(win);
    if (!doc) return { width: this.#opts.window?.width ?? 1280, height: this.#opts.window?.height ?? 900 };
    const value = (await this.#guard("read size", () =>
      this.#worldEval<[number, number]>(win, doc, "[window.innerWidth, window.innerHeight]"),
    )) as [number, number];
    return { width: value[0], height: value[1] };
  }

  async wait(key: string, condition: BrowserWait, timeoutMs: number): Promise<boolean> {
    const win = this.#win(key);
    return this.#guard(
      "wait for the page",
      async () => {
        const deadline = Date.now() + timeoutMs;
        if (condition.target === "url") {
          const matches = urlMatcher(condition.value);
          for (;;) {
            const info = await this.pageInfo(key).catch(() => ({ url: win.url, title: win.title }));
            if (matches(info.url)) return true;
            const left = deadline - Date.now();
            if (left <= 0) return false;
            await sleep(Math.min(left, 50));
          }
        }
        if (condition.target === "text") {
          const worlds = new Map<string, { docKey: string; world: IsolatedWorld }>();
          const expression = textPresentExpression(condition.value);
          for (;;) {
            let present = false;
            try {
              const docs = await this.#refreshDocs(win);
              for (const doc of docs) {
                try {
                  const docKey = `${doc.frameId}:${doc.generation}`;
                  const cached = worlds.get(doc.frameId);
                  const world = cached?.docKey === docKey ? cached.world : await this.#openWorld(win, doc);
                  worlds.set(doc.frameId, { docKey, world });
                  if (await this.#evalWorld<boolean>(win, doc, world, expression)) {
                    present = true;
                    break;
                  }
                } catch {
                  worlds.delete(doc.frameId);
                }
              }
            } catch {
              present = false;
              worlds.clear();
            }
            if (present !== condition.gone) return true;
            const left = deadline - Date.now();
            if (left <= 0) return false;
            await sleep(Math.min(left, 75));
          }
        }
        let seen = false;
        let world: IsolatedWorld | undefined;
        let docKey: string | undefined;
        for (;;) {
          try {
            const target = await this.#target(win, condition.value);
            seen = true;
            const key = `${target.doc.frameId}:${target.doc.generation}`;
            if (!world || docKey !== key) {
              world = await this.#openWorld(win, target.doc);
              docKey = key;
            }
            const state = await this.#elementState(win, target.doc, world, target.backendNodeId);
            if (condition.gone ? !state.visible : state.visible && !state.disabled) return true;
          } catch (error) {
            if (error instanceof BrowserActionError) {
              if (error.failure.reason === "earlier-page" && seen && condition.gone) return true;
              if (error.failure.reason !== "stale") throw error;
              if (condition.gone) return true;
            } else if (!/No node|no node|destroyed|context/i.test(first(error))) {
              throw error;
            } else {
              world = undefined;
              if (condition.gone) return true;
            }
          }
          const left = deadline - Date.now();
          if (left <= 0) return false;
          await sleep(Math.min(left, 75));
        }
      },
      Math.max(this.#opts.guardMs, timeoutMs + 5_000),
    );
  }

  async describe(key: string, ref: string | null): Promise<ElementInfo | null> {
    const win = this.#win(key);
    if (ref === null) {
      return this.#guard(
        "describe",
        async () => {
          await this.#refreshDocs(win);
          const doc = this.#mainDoc(win);
          if (!doc) return null;
          return this.#worldEval<ElementInfo | null>(win, doc, `(${DESCRIBE})(document.activeElement)`);
        },
        5_000,
      );
    }
    return this.#guard(
      "describe",
      async () => {
        let target: Target;
        try {
          target = await this.#target(win, ref);
        } catch (error) {
          if (error instanceof BrowserActionError && error.failure.reason === "stale") return null;
          throw error;
        }
        const world = await this.#openWorld(win, target.doc);
        const info = await this.#callOn(
          win,
          target.doc,
          world,
          target.backendNodeId,
          `function() { return (${DESCRIBE})(this); }`,
        );
        if (!info) return null;
        return { ...(info as ElementInfo), frameUrl: target.doc.url };
      },
      5_000,
    ).catch((error: unknown) => {
      if (error instanceof BrowserActionError && error.failure.reason === "stale") return null;
      if (
        /No node|no node|stale/i.test(first(error)) &&
        !(error instanceof Error && error.message === "No page is open. Call browser_open first.")
      )
        return null;
      throw error;
    });
  }

  #uploadTargetFunction(): string {
    return `function() {
      const node = this;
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
    }`;
  }

  async #uploadTargetInfo(
    win: WindowState,
    doc: FrameDoc,
    world: IsolatedWorld,
    backendNodeId: number,
  ): Promise<BrowserUploadTarget> {
    const state = await this.#elementState(win, doc, world, backendNodeId);
    if (state.stale) throw new BrowserActionError({ reason: "stale" }, win.url);
    const kind = (await this.#callOn(win, doc, world, backendNodeId, this.#uploadTargetFunction())) as
      | "input"
      | "chooser"
      | null;
    if (!kind) throw new Error("Choose an enabled file input or upload button from the latest snapshot.");
    return {
      kind,
      windowId: win.tabId,
      pageUrl: win.url,
      frameUrl: doc.url,
    };
  }

  uploadTarget(key: string, ref: string): Promise<BrowserUploadTarget> {
    const win = this.#win(key);
    return this.#action(win, "inspect the upload control", ref, async (target, world) =>
      this.#uploadTargetInfo(win, target.doc, world, target.backendNodeId),
    );
  }

  async #setInputFiles(win: WindowState, doc: FrameDoc, backendNodeId: number, file: BrowserUploadFile): Promise<void> {
    const world = await this.#openWorld(win, doc);
    const b64 = Buffer.from(file.bytes).toString("base64");
    await this.#callOn(
      win,
      doc,
      world,
      backendNodeId,
      `function(name, type, b64) {
        const el = this;
        if (!(el instanceof HTMLInputElement) || el.type !== "file") throw new Error("not a file input");
        const binary = atob(b64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        const transfer = new DataTransfer();
        transfer.items.add(new File([bytes], name, { type }));
        el.files = transfer.files;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return el.files ? el.files.length : 0;
      }`,
      [file.name, file.mediaType, b64],
    );
  }

  async #armOpenPicker(win: WindowState): Promise<string | undefined> {
    const key = `__reiPicker_${randomBytes(8).toString("hex")}`;
    try {
      const armed = await this.#evalMain<boolean>(
        win,
        `(() => {
          const arm = window.__reiArmOpenFilePicker;
          if (typeof arm !== "function") return false;
          const selection = arm(${this.#opts.guardMs});
          if (!selection) return false;
          window[${JSON.stringify(key)}] = selection;
          return true;
        })()`,
      );
      return armed ? key : undefined;
    } catch {
      return undefined;
    }
  }

  async #pickerFinished(win: WindowState, key: string): Promise<string | null | undefined> {
    try {
      return await this.#evalMain<string | null | undefined>(
        win,
        `(async () => {
          const selection = window[${JSON.stringify(key)}];
          if (!selection || typeof selection.finished !== "function") return undefined;
          return await selection.finished();
        })()`,
        { awaitPromise: true },
      );
    } catch {
      return undefined;
    }
  }

  async #cancelPicker(win: WindowState, key: string): Promise<void> {
    await this.#evalMain(
      win,
      `(() => {
        const selection = window[${JSON.stringify(key)}];
        if (selection && typeof selection.cancel === "function") selection.cancel();
        delete window[${JSON.stringify(key)}];
      })()`,
    ).catch(this.#tolerated);
  }

  async upload(
    key: string,
    ref: string,
    approved: BrowserUploadTarget,
    file: BrowserUploadFile,
    assertAuthorized: () => void,
  ): Promise<void> {
    const win = this.#win(key);
    await this.#action(win, "select the upload file", ref, async (target, world, signal) => {
      const { doc, backendNodeId: backendId } = target;
      const current = await this.#uploadTargetInfo(win, doc, world, backendId);
      const assertTarget = () => {
        if (
          win.docs.get(doc.frameId) !== doc ||
          win.closing ||
          this.#wins.get(key) !== win ||
          approved.windowId !== win.tabId ||
          approved.kind !== current.kind ||
          approved.pageUrl !== win.url ||
          approved.frameUrl !== doc.url
        )
          throw new Error("The upload destination changed. Take a new snapshot and request approval again.");
        assertAuthorized();
      };
      assertTarget();
      if (approved.kind === "input") {
        await this.#setInputFiles(win, doc, backendId, file);
        return;
      }
      if (win.uploadChooser) throw new Error("An upload is already waiting for a file chooser.");
      const pickerKey = await this.#armOpenPicker(win);
      let chooser: FileChooserOpened | undefined;
      let resolveChooser!: (value: FileChooserOpened | undefined) => void;
      const waiting = new Promise<FileChooserOpened | undefined>((resolve) => {
        resolveChooser = resolve;
        win.uploadChooser = (opened) => {
          if (chooser) return false;
          chooser = opened;
          resolve(opened);
          return true;
        };
      });
      const timer = setTimeout(() => resolveChooser(undefined), ACTION_MS);
      try {
        assertTarget();
        await this.#clickTarget(win, doc, world, backendId, signal, { human: false });
        const opened = await waiting;
        if (!opened) throw new Error("The button did not open a file chooser.");
        if (opened.frameId && opened.frameId !== doc.frameId) {
          throw new Error("The file chooser opened in a different frame. Select an upload control in that frame.");
        }
        assertTarget();
        await this.#setInputFiles(win, doc, opened.backendNodeId, file);
        if (pickerKey) {
          const error = await this.#pickerFinished(win, pickerKey);
          if (error) throw new Error(error);
        }
      } finally {
        clearTimeout(timer);
        delete win.uploadChooser;
        if (pickerKey) await this.#cancelPicker(win, pickerKey);
      }
    });
  }

  async captureDownload(key: string, url: string): Promise<CapturedDownload> {
    const win = this.#win(key);
    const maxBytes = this.#downloadLimit?.() ?? DEFAULT_DOWNLOAD_LIMIT;
    const result = (await this.#guard("capture download", async () => {
      await this.#refreshDocs(win);
      const doc = this.#mainDoc(win);
      if (!doc) throw new Error("No page is open. Call browser_open first.");
      return this.#worldEval<{ ok: boolean; error?: string; name?: string; mediaType?: string; base64?: string }>(
        win,
        doc,
        `(${CAPTURE_DOWNLOAD})(${JSON.stringify({ url, maxBytes })})`,
        { awaitPromise: true },
      );
    })) as { ok: boolean; error?: string; name?: string; mediaType?: string; base64?: string };
    if (!result.ok) throw new Error(result.error ?? "The page could not fetch that address.");
    const bytes = new Uint8Array(Buffer.from(result.base64 ?? "", "base64")) as Uint8Array<ArrayBuffer>;
    return {
      name: result.name || "download",
      mediaType: result.mediaType || "",
      bytes,
      url,
    };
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
      const source = `if (window.__reiDownloadConfig) window.__reiDownloadConfig.maxBytes = ${maxBytes};`;
      void (async () => {
        await this.#addInitScript(win, source).catch(this.#tolerated);
        await this.#evalMain(win, source).catch(this.#tolerated);
      })();
    }
  }

  #setSavePickerActive(win: WindowState, active: boolean): void {
    void this.#evalMain(win, `window.__reiSaveFilePickerActive = ${active};`).catch(this.#tolerated);
    if (active) {
      if (!win.savePickerScriptId) return;
      const identifier = win.savePickerScriptId;
      win.savePickerScriptId = undefined;
      void this.#send(win, "Page.removeScriptToEvaluateOnNewDocument", { identifier }).catch(this.#tolerated);
      return;
    }
    if (win.savePickerScriptId || win.savePickerInstalling) return;
    win.savePickerInstalling = true;
    void this.#send(win, "Page.addScriptToEvaluateOnNewDocument", {
      source: "window.__reiSaveFilePickerActive = false;",
    })
      .then((result) => {
        win.savePickerInstalling = false;
        const identifier = (result as { identifier?: string } | undefined)?.identifier;
        if (!identifier) return;
        if (win.dialogMode !== "ask" || win.closing || win.savePickerScriptId) {
          void this.#send(win, "Page.removeScriptToEvaluateOnNewDocument", { identifier }).catch(this.#tolerated);
          return;
        }
        win.savePickerScriptId = identifier;
      })
      .catch(() => {
        win.savePickerInstalling = false;
      });
  }

  setTakeover(key: string, info: { active: boolean; reason?: string | null; agent?: string }): void {
    const win = this.#wins.get(key);
    if (!win || win.closing) return;
    if (typeof this.#opts.source.setTakeover !== "function") return;
    void this.#opts.source
      .setTakeover(win.tabId, info.active, {
        ...(info.reason ? { reason: info.reason } : {}),
        ...(info.agent ? { agent: info.agent } : {}),
      })
      .catch((error) => this.#opts.log.warn("browser.takeover_failed", classifyError(error)));
  }

  setDialogMode(key: string, mode: "auto" | "ask"): void {
    const win = this.#wins.get(key);
    if (!win) return;
    win.dialogMode = mode;
    this.#setSavePickerActive(win, mode === "auto");
    void this.#send(win, "Page.setInterceptFileChooserDialog", { enabled: mode === "auto" }).catch(this.#tolerated);
    if (mode === "ask") {
      win.downloadsFromPage.abortActive("The download stopped because the user took over the browser.");
    }
    void this.#updateFetch(win);
    if (mode === "auto" && win.dialog) {
      const dialog = win.dialog;
      win.dialog = undefined;
      void this.#send(win, "Page.handleJavaScriptDialog", {
        accept: dialog.kind === "alert" || dialog.kind === "beforeunload",
      }).catch(this.#tolerated);
    }
  }

  async handleDialog(key: string, accept: boolean, text?: string): Promise<void> {
    const win = this.#win(key);
    const dialog = win.dialog;
    if (!dialog) return;
    win.dialog = undefined;
    try {
      await this.#guard("answer dialog", () =>
        this.#send(win, "Page.handleJavaScriptDialog", {
          accept,
          ...(accept && dialog.kind === "prompt" && text !== undefined ? { promptText: text } : {}),
        }).catch(this.#tolerated),
      ).catch(this.#tolerated);
    } finally {
      this.#nudgeScreencast(win);
    }
  }

  setNavigationGuard(key: string, allow: ((url: URL) => boolean) | null): void {
    const win = this.#wins.get(key);
    if (!win) return;
    win.guard = allow;
    void this.#updateFetch(win);
  }

  // ---- screenshots, live view and input ----------------------------------------------------------------------------------

  async screenshot(
    key: string,
    options: { annotate?: boolean } = {},
  ): Promise<{ data: string; mimeType: "image/jpeg"; labels?: ScreenshotLabel[] }> {
    const win = this.#win(key);
    if (options.annotate !== true) {
      const data = await this.#guard("screenshot", async () => {
        const result = (await this.#send(win, "Page.captureScreenshot", {
          format: "jpeg",
          quality: 70,
          fromSurface: true,
        })) as { data?: string };
        if (!result?.data) throw new Error("The browser did not return a picture.");
        return result.data;
      });
      return { data, mimeType: "image/jpeg" };
    }
    return this.#guard("screenshot", async () => {
      await this.#settleDocument(win);
      const captured = await this.#captureSnapshot(win, true);
      const attr = `data-${randomBytes(6).toString("hex")}`;
      const labels = captured.labels ?? [];
      const tagged = labels.slice(0, 150).map((entry) => ({
        label: entry.label,
        box: entry.box,
      }));
      let drawn = false;
      try {
        if (tagged.length > 0) {
          await this.#refreshDocs(win);
          const doc = this.#mainDoc(win);
          if (!doc) throw new Error("No page is open. Call browser_open first.");
          drawn = true;
          await this.#worldEval(
            win,
            doc,
            `(${OVERLAY})(${JSON.stringify({
              attr,
              items: tagged.map((item) => ({
                ref: item.label.ref,
                x: item.box.x,
                y: item.box.y,
                width: item.box.width,
                height: item.box.height,
              })),
            })})`,
          );
        }
        const result = (await this.#send(win, "Page.captureScreenshot", {
          format: "jpeg",
          quality: 70,
          fromSurface: true,
        })) as { data?: string };
        if (!result?.data) throw new Error("The browser did not return a picture.");
        return { data: result.data, mimeType: "image/jpeg" as const, labels: tagged.map((item) => item.label) };
      } finally {
        if (drawn) {
          const doc = this.#mainDoc(win);
          if (doc) await this.#worldEval(win, doc, `(${UNOVERLAY})(${JSON.stringify(attr)})`).catch(this.#tolerated);
        }
      }
    });
  }

  async startScreencast(key: string, onFrame: (jpeg: Uint8Array) => void): Promise<() => Promise<void>> {
    const win = this.#win(key);
    if (win.screencast) this.#stopScreencast(win);
    const state: ScreencastState = {
      onFrame,
      viewport: undefined,
      timer: undefined,
      pollTimer: undefined,
      pollAt: undefined,
      frames: 0,
      visible: undefined,
      capturing: false,
      captureAgain: false,
      unchanged: 0,
      lastCapturedData: undefined,
    };
    win.screencast = state;
    try {
      await this.#guard("start screencast", () =>
        this.#send(
          win,
          "Page.startScreencast",
          {
            format: "jpeg",
            quality: 60,
            maxWidth: 1280,
            maxHeight: 900,
            everyNthFrame: 1,
          },
          undefined,
          { background: true },
        ),
      );
    } catch (error) {
      if (win.screencast === state) this.#stopScreencast(win);
      throw error;
    }
    if (win.screencast === state && state.frames === 0 && state.visible !== false && !state.capturing) {
      state.timer = setTimeout(() => {
        state.timer = undefined;
        if (win.screencast !== state || state.frames > 0 || state.visible === false || state.capturing) return;
        void this.#captureScreencastFrame(win, state);
      }, SCREENCAST_INITIAL_MS);
      state.timer.unref?.();
    }
    return async () => {
      if (win.screencast === state) {
        this.#stopScreencast(win);
        await this.#send(win, "Page.stopScreencast", undefined, undefined, { background: true }).catch(this.#tolerated);
      }
    };
  }

  async input(key: string, message: PointerInput): Promise<void> {
    const win = this.#win(key);
    let wake: (() => void) | undefined;
    const dialogUp = new Promise<void>((resolve) => {
      wake = resolve;
      win.onDialog.add(resolve);
    });
    const sent = this.#dispatchInput(win, message);
    sent.catch(() => undefined);
    try {
      await this.#guard("input", () => Promise.race([sent, dialogUp]));
    } finally {
      if (wake) win.onDialog.delete(wake);
      this.#nudgeScreencast(win);
    }
  }

  async #dispatchInput(win: WindowState, message: PointerInput): Promise<void> {
    switch (message.type) {
      case "mouse":
        await this.#send(win, "Input.dispatchMouseEvent", win.mapper.mouse(message));
        win.pointer = { x: Math.round(message.x), y: Math.round(message.y) };
        if (message.action === "up") await this.#offerSelect(win);
        break;
      case "wheel":
        await this.#send(win, "Input.dispatchMouseEvent", win.mapper.wheel(message));
        break;
      case "key":
        await this.#send(win, "Input.dispatchKeyEvent", win.mapper.key(message));
        break;
      case "text":
        await this.#send(win, "Input.insertText", { text: message.text });
        break;
    }
  }

  async #offerSelect(win: WindowState): Promise<void> {
    await this.#refreshDocs(win).catch(this.#tolerated);
    const doc = this.#mainDoc(win);
    if (!doc) return;
    const state = (await this.#worldEval<{ multiple: boolean; options: SelectOption[] } | null>(
      win,
      doc,
      SELECT_STATE,
    ).catch(() => null)) as { multiple: boolean; options: SelectOption[] } | null;
    if (!state) return;
    await this.#send(win, "Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    }).catch(this.#tolerated);
    await this.#send(win, "Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    }).catch(this.#tolerated);
    this.#emit({ type: "select", key: win.key, options: state.options, multiple: state.multiple });
  }

  async setSelectValues(key: string, values: string[]): Promise<void> {
    const win = this.#win(key);
    try {
      await this.#guard("select", async () => {
        await this.#refreshDocs(win);
        const doc = this.#mainDoc(win);
        if (!doc) return;
        await this.#worldEval(win, doc, `(${SET_SELECT})(${JSON.stringify(values.slice(0, 200))})`);
      });
    } finally {
      this.#nudgeScreencast(win);
    }
  }

  async navigate(key: string, action: "back" | "forward" | "reload"): Promise<void> {
    const win = this.#win(key);
    try {
      await this.#guard(
        "navigate",
        async () => {
          if (action === "reload") {
            await this.#settle(win, () => this.#send(win, "Page.reload"));
            return;
          }
          const history = (await this.#send(win, "Page.getNavigationHistory")) as {
            currentIndex: number;
            entries: { id?: number }[];
          };
          const index = history.currentIndex + (action === "back" ? -1 : 1);
          const entry = history.entries[index];
          if (entry?.id === undefined) return;
          await this.#settle(win, () => this.#send(win, "Page.navigateToHistoryEntry", { entryId: entry.id }));
        },
        NAV_MS + 5_000,
      ).catch(this.#tolerated);
    } finally {
      this.#nudgeScreencast(win);
    }
  }

  async elementAt(key: string, x: number, y: number): Promise<{ role: string; name: string } | null> {
    const win = this.#win(key);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    await this.#refreshDocs(win).catch(this.#tolerated);
    const doc = this.#mainDoc(win);
    if (!doc) return null;
    const info = (await this.#worldEval<ElementInfo | null>(
      win,
      doc,
      `(${DESCRIBE})(document.elementFromPoint(${Math.round(x)}, ${Math.round(y)}))`,
    ).catch(() => null)) as ElementInfo | null;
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
      const created: DirectInspectionState = { refs: 1, detach: [] };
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
      await this.#detachInspection(win, kind, current, true);
    };
  }

  async #attachNetworkInspection(win: WindowState, state: DirectInspectionState): Promise<void> {
    let capture!: CdpNetworkCapture;
    capture = new CdpNetworkCapture({
      emit: (entry: NetworkEntry) => {
        if (win.inspection.network !== state || win.closing || this.#wins.get(win.key) !== win) return;
        this.#emit({ type: "network", key: win.key, entry });
      },
      readBody: async (requestId, sessionId) =>
        (await this.#send(win, "Network.getResponseBody", { requestId }, sessionId).catch(this.#tolerated)) as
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
      state.detach.push(this.#listen(win, method, (params, sessionId) => capture.onEvent(method, params, sessionId)));
    }
    await this.#send(win, "Network.enable", NETWORK_ENABLE_PARAMS);
    await Promise.all(
      [...win.childSessions.keys()].map((sessionId) =>
        this.#send(win, "Network.enable", NETWORK_ENABLE_PARAMS, sessionId).catch(this.#tolerated),
      ),
    );
  }

  async #attachConsoleInspection(win: WindowState, kind: "console", state: DirectInspectionState): Promise<void> {
    const emit = (entry: ConsoleEntry | undefined) => {
      if (!entry || win.inspection[kind] !== state || win.closing || this.#wins.get(win.key) !== win) return;
      this.#emit({ type: "console", key: win.key, entry });
    };
    const binding = `__reiConsole${randomBytes(8).toString("hex")}`;
    state.consoleBinding = binding;
    state.detach.push(
      this.#listen(win, "Log.entryAdded", (params) => emit(consoleFromLog(params))),
      this.#listen(win, "Runtime.bindingCalled", (params) => {
        const record = params && typeof params === "object" ? (params as Record<string, unknown>) : {};
        if (record.name !== binding || typeof record.payload !== "string") return;
        emit(consoleFromBinding(record.payload));
      }),
    );
    await this.#send(win, "Runtime.addBinding", { name: binding });
    const script = consoleInspectionScript(binding);
    const identifier = await this.#send(win, "Page.addScriptToEvaluateOnNewDocument", { source: script })
      .then((result) => {
        const value =
          result && typeof result === "object" ? (result as { identifier?: unknown }).identifier : undefined;
        return typeof value === "string" ? value : undefined;
      })
      .catch(this.#tolerated);
    if (identifier !== undefined) state.consoleScriptId = identifier;
    await this.#evalMain(win, script).catch(this.#tolerated);
    await this.#send(win, "Log.enable");
    const childIds = [...win.childSessions.keys()];
    await Promise.all([
      ...childIds.map((sessionId) =>
        this.#send(win, "Runtime.addBinding", { name: binding }, sessionId).catch(this.#tolerated),
      ),
      ...childIds.map((sessionId) => this.#send(win, "Log.enable", {}, sessionId).catch(this.#tolerated)),
    ]);
  }

  async #detachInspection(
    win: WindowState,
    kind: InspectionKind,
    state: DirectInspectionState,
    disable: boolean,
  ): Promise<void> {
    for (const detach of state.detach.splice(0)) {
      try {
        detach();
      } catch {}
    }
    state.capture?.clear();
    state.capture = undefined;
    if (!disable) {
      state.consoleBinding = undefined;
      state.consoleScriptId = undefined;
      return;
    }
    if (kind === "console" && state.consoleBinding) {
      const binding = state.consoleBinding;
      if (state.consoleScriptId) {
        const scriptId = state.consoleScriptId;
        await this.#send(win, "Page.removeScriptToEvaluateOnNewDocument", { identifier: scriptId }).catch(
          () => undefined,
        );
      }
      const cleanup = consoleInspectionCleanupScript(binding);
      await Promise.all([
        this.#evalMain(win, cleanup).catch(this.#tolerated),
        ...[...win.childSessions.keys()].map((sessionId) =>
          this.#send(win, "Runtime.evaluate", { expression: cleanup, returnByValue: true }, sessionId).catch(
            () => undefined,
          ),
        ),
      ]);
      await this.#send(win, "Runtime.removeBinding", { name: binding }).catch(this.#tolerated);
      state.consoleBinding = undefined;
      state.consoleScriptId = undefined;
    }
    const method = kind === "network" ? "Network.disable" : "Log.disable";
    await this.#send(win, method).catch(this.#tolerated);
    await Promise.all(
      [...win.childSessions.keys()].map((sessionId) => this.#send(win, method, {}, sessionId).catch(this.#tolerated)),
    );
  }

  async #dropInspection(win: WindowState, disable: boolean): Promise<void> {
    const inspection = win.inspection;
    win.inspection = {};
    for (const kind of ["network", "console"] as const) {
      const state = inspection[kind];
      if (state) await this.#detachInspection(win, kind, state, disable);
    }
  }

  async release(): Promise<void> {
    // The direct driver holds no browser connection of its own; each window is one tab.
  }

  async close(): Promise<void> {
    this.#stopped = true;
    if (this.#poll) clearInterval(this.#poll);
    this.#poll = undefined;
    for (const off of this.#off) off();
    const wins = [...this.#wins.values()];
    this.#wins.clear();
    this.#byTab.clear();
    for (const win of wins) {
      win.closing = true;
      this.#wakeNetQuiet(win);
      this.#wakeInterceptedDownloads(win);
      win.onInterceptedDownload.clear();
      for (const wake of win.onDialog) wake();
      win.onDialog.clear();
      this.#stopScreencast(win);
      void this.#dropInspection(win, false);
      win.downloadsFromPage.clear();
      win.downloadHints = [];
    }
    await Promise.all(wins.map((win) => this.#opts.source.close(win.tabId).catch(this.#tolerated)));
  }
}
