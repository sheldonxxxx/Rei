// The owner's tabs Rei may use (ADR 0033, spec §4.5): the ones it opened, in their own window and a tab group "Rei",
// the ones they open, and the ones the owner lent from the popup. Each is attached with chrome.debugger 1.3 and Rei's
// DevTools commands go to it after the on-device guardrails (no destructive browser methods or restricted URL schemes,
// no Page.bringToFront outside takeover); on a safe reattach active domain enables are restored and inflight read-only
// commands retry once, while mutating commands fail fast. A tab Rei neither opened nor was lent is never touched. Calls
// and events are the link's `browser` channel (docs/device-link.md).
import type { ChromeApi, ChromeTab, DebuggeeTarget, DownloadItem } from "./chrome-api.ts";
import type { BrowserEvent } from "./wire.ts";

const DEBUGGER_VERSION = "1.3";
const GROUP_TITLE = "Rei";
/** How long a CDP `downloadWillBegin` waits for Chrome's download item with its URL. */
const MATCH_MS = 60_000;
/** Without that event: a download that starts this soon after Rei acted in a tab is taken to be that tab's. */
const FALLBACK_MS = 30_000;
/** Key prefix for a download item → tab mapping persisted across MV3 worker restarts. */
const DOWNLOAD_KEY = "reiDownload:";
/** Chrome DevTools methods a tab must never run at Rei's request: they affect the whole browser profile. */
const BLOCKED_METHODS = new Set([
  "Network.clearBrowserCookies",
  "Network.clearBrowserCache",
  "Storage.clearCookies",
  "Storage.deleteCookies",
  "Storage.clearDataForOrigin",
  "Storage.clearDataForStorageKey",
  "Storage.getTrustTokens",
  "Browser.close",
  "Browser.grantPermissions",
  "Browser.setPermission",
  "Browser.resetPermissions",
  "ServiceWorker.stopAllWorkers",
]);
const RESTRICTED_SCHEME = /^(?:file|chrome|chrome-extension|chrome-untrusted|devtools|view-source|javascript|data):/i;
const REPLAYABLE_EXACT = new Set(["DOM.describeNode", "Page.captureScreenshot", "Page.createIsolatedWorld"]);

interface Inflight {
  tabId: number;
  target: DebuggeeTarget;
  method: string;
  params?: Record<string, unknown>;
  /** Read-only main-target command that may be retried once after a non-user detach. */
  replayable: boolean;
  /** Ignore the obsolete sendCommand callback after detach. */
  detached: boolean;
  /** Kept across a reattach to be retried and resolve the caller with its real result. */
  awaitingReplay: boolean;
  /** Send attempt counter so a superseded callback can never settle the current attempt. */
  attempt: number;
  settled: boolean;
  resolve(value: unknown): void;
  reject(error: unknown): void;
  finished: Promise<void>;
}

interface CdpDownload {
  tabId: number;
  guid?: string;
  url: string;
  suggestedFilename?: string;
  at: number;
  totalBytes?: number;
}

interface Tab {
  /** The owner lent it: Rei detaches and ungroups it at the end instead of closing it. */
  lent: boolean;
  /** A lent tab Rei has taken (`tab.adopt`). */
  adopted?: boolean;
  /** The main-frame URL, for matching a download's referrer. */
  url: string;
  /** When Rei last navigated or sent input to it (the download fallback). */
  actedAt: number;
  /** The owner is in an active takeover of this tab (`tab.takeover`); only then may Page.bringToFront run. */
  takeover: boolean;
  /** Active main-target domain enables capped at the latest params (`Page`, `Network`, `Fetch`, ...). */
  domains: Map<string, Record<string, unknown> | undefined>;
  /** At most one auto-reattach per tab; later non-user detaches close the tab out. */
  recoverAttempted?: boolean;
  /** The in-progress recovery, if any. */
  recovery?: { cancelled: boolean };
  /** Incoming sends wait for an active recovery before using the debugger. */
  recovering?: Promise<boolean>;
}

export class RelayError extends Error {}

export class TabRelay {
  readonly #chrome: ChromeApi;
  readonly #emit: (event: BrowserEvent) => void;
  readonly #now: () => number;
  readonly #tabs = new Map<number, Tab>();
  /** Tabs Rei is closing or giving back: their removal is not reported as the owner's. */
  readonly #leaving = new Set<number>();
  #blocked: string[] = [];
  /** CDP `downloadWillBegin` events seen, waiting for their `chrome.downloads` items. */
  #cdpDownloads: CdpDownload[] = [];
  /** Download item id → the tab it came from (mirrored in `chrome.storage.session`). */
  readonly #downloads = new Map<number, number>();
  /** Download item id → its early metadata, for interrupted downloads with no final filename. */
  readonly #downloadMeta = new Map<number, { tabId: number; name: string; totalBytes: number }>();
  /** Downloads not attributed to a held tab: if Chrome redirected one into Rei Link's staging folder, rescue it. */
  readonly #strayDownloads = new Set<number>();
  /** Rei Link's private app-owned staging directory; `downloadPath` from server CDP calls is pinned to it. */
  #downloadDir: string | undefined;
  /** Pending `chrome.debugger.sendCommand` calls, keyed by `${tabId}:${sessionId ?? ""}`. */
  readonly #inflight = new Map<string, Set<Inflight>>();

  constructor(chrome: ChromeApi, emit: (event: BrowserEvent) => void, now: () => number = Date.now) {
    this.#chrome = chrome;
    this.#emit = emit;
    this.#now = now;
  }

  /** Starts listening to Chrome; returns the function that stops it. */
  start(): () => void {
    const c = this.#chrome;
    const onEvent = (source: DebuggeeTarget, method: string, params?: object) => this.#onEvent(source, method, params);
    const onDetach = (source: DebuggeeTarget, reason: string) => this.#onDetach(source, reason);
    const onRemoved = (tabId: number) => {
      this.#rejectInflight(tabId, "The tab was closed.");
      this.#gone(tabId, "The tab was closed.");
    };
    const onCreated = (tab: ChromeTab) => void this.#onCreated(tab);
    const onUpdated = (tabId: number, change: { groupId?: number }) => {
      // Moved out of the "Rei" group: the owner took the tab back.
      if (change.groupId === -1 && this.#tabs.has(tabId) && !this.#leaving.has(tabId))
        void this.#release(tabId, "The owner took the tab back.", true);
    };
    const onDownload = (item: DownloadItem) => this.#onDownload(item);
    const onChanged = (delta: { id: number; state?: { current?: string }; error?: { current?: string } }) =>
      void this.#onDownloadChanged(delta);
    c.debugger.onEvent.addListener(onEvent);
    c.debugger.onDetach.addListener(onDetach);
    c.tabs.onRemoved.addListener(onRemoved);
    c.tabs.onCreated.addListener(onCreated);
    c.tabs.onUpdated.addListener(onUpdated);
    c.downloads.onCreated.addListener(onDownload);
    c.downloads.onChanged.addListener(onChanged);
    return () => {
      c.debugger.onEvent.removeListener(onEvent);
      c.debugger.onDetach.removeListener(onDetach);
      c.tabs.onRemoved.removeListener(onRemoved);
      c.tabs.onCreated.removeListener(onCreated);
      c.tabs.onUpdated.removeListener(onUpdated);
      c.downloads.onCreated.removeListener(onDownload);
      c.downloads.onChanged.removeListener(onChanged);
    };
  }

  /** Rei Link's private staging folder for downloads; every held tab saves directly there without a Save As prompt. */
  setDownloadDir(dir: string | undefined): void {
    const trimmed = typeof dir === "string" ? dir.trim() : "";
    this.#downloadDir = trimmed !== "" ? trimmed : undefined;
    for (const [tabId] of this.#tabs) void this.#configureDownloads(tabId);
  }

  /** The sites the owner keeps from Rei: hosts (`bank.example`, with its subdomains) or origins. */
  setBlocked(blocked: readonly string[]): void {
    this.#blocked = blocked.map(hostOf).filter((h) => h !== "");
    for (const [tabId] of this.#tabs)
      void this.#chrome.tabs
        .get(tabId)
        .then((tab) => this.#closeIfBlocked(tabId, tab.url ?? ""))
        .catch(() => undefined);
  }

  /** The tabs Rei holds, for the popup. */
  holds(tabId: number): "opened" | "lent" | undefined {
    const tab = this.#tabs.get(tabId);
    return tab === undefined ? undefined : tab.lent ? "lent" : "opened";
  }

  /** One call of the `browser` channel. */
  async call(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "tab.open":
        return this.#open(String(params.url ?? "about:blank"), size(params));
      case "tab.close":
        await this.#release(this.#own(params.tabId), undefined, false);
        return {};
      case "tab.resize": {
        const tabId = this.#own(params.tabId);
        // A lent tab is in the owner's own window: Rei does not resize it.
        if (this.#tabs.get(tabId)?.lent) return {};
        const tab = await this.#chrome.tabs.get(tabId);
        await this.#chrome.windows.update(tab.windowId, { ...size(params), state: "normal" });
        return {};
      }
      case "tab.send":
        return this.#send(params);
      case "tab.adopt":
        return this.#adopt();
      case "tab.takeover": {
        const tabId = this.#own(params.tabId);
        this.setTakeover(tabId, params.active === true);
        this.#tabs.get(tabId)!.actedAt = this.#now();
        return {};
      }
      default:
        throw new RelayError(`Unknown call ${method}.`);
    }
  }

  /** Marks whether the owner is in an active takeover of a held tab (server takeover events). */
  setTakeover(tabId: number | string, active: boolean): void {
    const tab = this.#tabs.get(Number(tabId));
    if (!tab) return;
    tab.takeover = active;
    if (!active) tab.actedAt = this.#now();
  }

  /** Rei takes the tab lent most recently that it has not taken yet. */
  async #adopt(): Promise<{ tabId: string; url: string; title: string }> {
    const waiting = [...this.#tabs].filter(([, tab]) => tab.lent && !tab.adopted);
    const last = waiting[waiting.length - 1];
    if (!last)
      throw new RelayError(
        'No tab is lent to Rei. Ask the user to open the page, click the Rei extension and choose "Lend this tab to Rei".',
      );
    const [tabId, held] = last;
    const tab = await this.#chrome.tabs.get(tabId);
    held.adopted = true;
    return { tabId: String(tabId), url: tab.url ?? "", title: tab.title ?? "" };
  }

  /** The owner lends the tab they are looking at (the popup's "Lend this tab to Rei"). */
  async lend(tabId: number): Promise<void> {
    if (this.#tabs.has(tabId)) return;
    const tab = await this.#chrome.tabs.get(tabId);
    const url = tab.url ?? tab.pendingUrl ?? "";
    const blocked = this.#blockedBy(url);
    if (blocked) throw new RelayError(`${blocked} is one of the sites you keep from Rei.`);
    if (!/^https?:/.test(url)) throw new RelayError("Only a web page (http or https) can be lent to Rei.");
    await this.#attach(tabId);
    this.#tabs.set(tabId, { lent: true, url, actedAt: 0, takeover: false, domains: new Map() });
    await this.#group(tabId, tab.windowId);
    await this.#configureDownloads(tabId);
    this.#emit({ type: "tab.lent", tabId: String(tabId), url, title: tab.title ?? "" });
  }

  /** The owner takes a lent or opened tab back (the popup's "Take back"): Rei lets go of it, and it stays open. */
  async takeBack(tabId: number): Promise<void> {
    if (this.#tabs.has(tabId)) await this.#release(tabId, "The owner took the tab back.", true);
  }

  /** The link to Rei is gone (stopped lending, Rei Link quit): close the tabs Rei opened and let go of lent ones. */
  async releaseAll(): Promise<void> {
    const tabs = [...this.#tabs];
    this.#tabs.clear();
    this.#cdpDownloads = [];
    this.#downloads.clear();
    this.#downloadMeta.clear();
    for (const [tabId] of tabs) this.#rejectInflight(tabId, "The tab was released.");
    if (tabs[0] && this.#downloadDir) await this.#resetDownloadBehavior(tabs[0][0]);
    await Promise.all(
      tabs.map(async ([tabId, tab]) => {
        this.#leaving.add(tabId);
        try {
          await this.#chrome.debugger.detach({ tabId }).catch(() => undefined);
          if (tab.lent) await this.#chrome.tabs.ungroup(tabId).catch(() => undefined);
          else await this.#chrome.tabs.remove(tabId).catch(() => undefined);
        } finally {
          this.#leaving.delete(tabId);
        }
      }),
    );
  }

  async #open(rawUrl: string, dims: { width?: number; height?: number }): Promise<unknown> {
    const scheme = restrictedSchemeOf(rawUrl);
    if (scheme) throw new RelayError(`Rei cannot open a ${scheme} URL.`);
    const url = normalizeNavigateUrl(rawUrl);
    const blocked = this.#blockedBy(url);
    if (blocked) throw new RelayError(`${blocked} is one of the sites the owner keeps from Rei.`);
    const win = await this.#chrome.windows.create({ url: "about:blank", focused: false, type: "normal", ...dims });
    const tabId = win.tabs?.[0]?.id;
    if (tabId === undefined || win.id === undefined) throw new RelayError("Chrome did not open a window.");
    try {
      await this.#attach(tabId);
    } catch (error) {
      await this.#chrome.tabs.remove(tabId).catch(() => undefined);
      throw error;
    }
    this.#tabs.set(tabId, { lent: false, url, actedAt: this.#now(), takeover: false, domains: new Map() });
    await this.#group(tabId, win.id);
    await this.#configureDownloads(tabId);
    if (url !== "about:blank") {
      try {
        await this.#trackedSend(tabId, { tabId }, "Page.navigate", { url });
      } catch (error) {
        await this.#release(tabId, undefined, false);
        throw error;
      }
    }
    return { tabId: String(tabId), url, title: "" };
  }

  async #send(params: Record<string, unknown>): Promise<unknown> {
    const tabId = this.#own(params.tabId);
    const method = String(params.method ?? "");
    let args = (params.params ?? undefined) as Record<string, unknown> | undefined;
    if (BLOCKED_METHODS.has(method)) throw new RelayError(`${method} is blocked by the Rei extension.`);
    if (method === "Page.bringToFront" && !this.#tabs.get(tabId)!.takeover)
      throw new RelayError("Page.bringToFront is only allowed during an active takeover.");
    if (method === "Browser.setDownloadBehavior" || method === "Page.setDownloadBehavior") {
      const behavior = String(args?.behavior ?? "");
      const next: Record<string, unknown> = { ...(args ?? {}) };
      if (behavior === "allow" || behavior === "allowAndName") {
        if (!this.#downloadDir) throw new RelayError("No staging download directory is configured.");
        next.downloadPath = this.#downloadDir;
        if (method === "Browser.setDownloadBehavior") next.eventsEnabled = true;
      } else {
        delete next.downloadPath;
      }
      args = next;
    }
    if (method === "Page.navigate" || method === "Target.createTarget") {
      const raw = String(args?.url ?? "");
      const url = method === "Page.navigate" ? normalizeNavigateUrl(raw) : raw;
      if (method === "Page.navigate" && url !== raw) args = { ...(args ?? {}), url };
      const scheme = restrictedSchemeOf(url);
      if (scheme) throw new RelayError(`Rei cannot open a ${scheme} URL.`);
      const blocked = this.#blockedBy(url);
      if (blocked) throw new RelayError(`${blocked} is one of the sites the owner keeps from Rei.`);
    }
    const tab = this.#tabs.get(tabId)!;
    if (tab.recovering) {
      const recovered = await tab.recovering;
      if (!recovered || this.#tabs.get(tabId) !== tab)
        throw new RelayError("The tab's debugger detached and could not be reattached.");
    }
    if (
      method === "Page.navigate" ||
      method === "Page.reload" ||
      method.startsWith("Input.") ||
      method === "Page.bringToFront"
    )
      tab.actedAt = this.#now();
    const target: DebuggeeTarget =
      typeof params.sessionId === "string" ? { tabId, sessionId: params.sessionId } : { tabId };
    const result = await this.#trackedSend(tabId, target, method, args);
    const dot = method.indexOf(".");
    const domain = dot > 0 ? method.slice(0, dot) : "";
    const verb = dot > 0 ? method.slice(dot + 1) : "";
    if (target.sessionId === undefined && (verb === "enable" || verb === "disable")) {
      if (verb === "enable") tab.domains.set(domain, args !== undefined ? { ...args } : undefined);
      else tab.domains.delete(domain);
    }
    return result ?? {};
  }

  /** Attaches to a tab; a foreign extension URL is refused with a clean error rather than Chrome's raw one. */
  async #attach(tabId: number): Promise<void> {
    try {
      await this.#chrome.debugger.attach({ tabId }, DEBUGGER_VERSION);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/Cannot access a chrome-extension:\/\/ URL/i.test(message))
        throw new RelayError("Chrome will not let Rei attach to this tab because it is a chrome-extension:// URL.");
      throw error;
    }
  }

  /** Runs one CDP command tracked by tab and session so detach handling can reject or replay it. */
  #trackedSend(
    tabId: number,
    target: DebuggeeTarget,
    method: string,
    args?: Record<string, unknown>,
  ): Promise<unknown> {
    const key = `${tabId}:${target.sessionId ?? ""}`;
    return new Promise((resolve, reject) => {
      const set = this.#inflight.get(key) ?? new Set<Inflight>();
      this.#inflight.set(key, set);
      let finish!: () => void;
      const finished = new Promise<void>((done) => {
        finish = done;
      });
      const entry: Inflight = {
        tabId,
        target,
        method,
        ...(args !== undefined ? { params: args } : {}),
        replayable: target.sessionId === undefined && isReplayable(method),
        detached: false,
        awaitingReplay: false,
        attempt: 0,
        settled: false,
        finished,
        resolve: (value) => {
          if (entry.settled) return;
          entry.settled = true;
          this.#forgetInflight(entry);
          finish();
          resolve(value);
        },
        reject: (error) => {
          if (entry.settled) return;
          entry.settled = true;
          this.#forgetInflight(entry);
          finish();
          reject(error);
        },
      };
      set.add(entry);
      this.#issue(entry);
    });
  }

  /** Sends one tracked command and settles its entry unless a detach or a newer attempt obsoleted it. */
  #issue(entry: Inflight): void {
    const attempt = ++entry.attempt;
    entry.detached = false;
    entry.awaitingReplay = false;
    const current = () => !entry.detached && entry.attempt === attempt;
    try {
      this.#chrome.debugger.sendCommand(entry.target, entry.method, entry.params).then(
        (result) => {
          if (current()) entry.resolve(result);
        },
        (error) => {
          if (current()) entry.reject(error);
        },
      );
    } catch (error) {
      if (current()) entry.reject(error);
    }
  }

  #forgetInflight(entry: Inflight): void {
    const key = `${entry.tabId}:${entry.target.sessionId ?? ""}`;
    const set = this.#inflight.get(key);
    if (!set) return;
    set.delete(entry);
    if (set.size === 0 && this.#inflight.get(key) === set) this.#inflight.delete(key);
  }

  /** All tracked commands (settled or not yet forgotten) for one tab. */
  #inflightFor(tabId: number): Inflight[] {
    const out: Inflight[] = [];
    for (const key of this.#inflight.keys())
      if (key.startsWith(`${tabId}:`)) for (const entry of this.#inflight.get(key) ?? []) out.push(entry);
    return out;
  }

  /** Rejects every command still waiting on the debugger for one tab. */
  #rejectInflight(tabId: number, message: string): void {
    const error = new RelayError(message);
    for (const entry of this.#inflightFor(tabId)) {
      entry.detached = true;
      entry.awaitingReplay = false;
      entry.reject(error);
    }
  }

  /** On a recoverable detach: mutating commands reject at once; read-only main-target ones wait for one replay. */
  #holdReplayable(tabId: number, message: string): void {
    const error = new RelayError(message);
    for (const entry of this.#inflightFor(tabId)) {
      entry.detached = true;
      if (entry.replayable && !entry.settled) {
        entry.awaitingReplay = true;
      } else {
        entry.awaitingReplay = false;
        entry.reject(error);
      }
    }
  }

  /** Chrome or the owner ended the debugger session; recover once when it was not the owner's doing. */
  #onDetach(source: DebuggeeTarget, reason: string): void {
    const tabId = source.tabId;
    if (tabId === undefined) return;
    const message = `The tab's debugger detached (${reason}).`;
    const tab = this.#tabs.get(tabId);
    if (tab?.recovering) {
      if (tab.recovery) tab.recovery.cancelled = true;
      this.#rejectInflight(tabId, message);
      if (this.#tabs.get(tabId) === tab && !this.#leaving.has(tabId))
        this.#gone(tabId, `The tab's debugger detached again during recovery (${reason}).`);
      return;
    }
    if (this.#leaving.has(tabId)) {
      this.#rejectInflight(tabId, message);
      return;
    }
    if (!tab) {
      this.#rejectInflight(tabId, message);
      return;
    }
    const ownerEnded = reason === "canceled_by_user" || reason === "target_closed";
    if (ownerEnded || tab.recoverAttempted) {
      this.#rejectInflight(tabId, message);
      this.#gone(
        tabId,
        ownerEnded ? detachReason(reason) : `The tab's debugger detached again after recovery (${reason}).`,
      );
      return;
    }
    this.#holdReplayable(tabId, message);
    tab.recoverAttempted = true;
    const recovery = { cancelled: false };
    tab.recovery = recovery;
    const promise = this.#recover(tabId, tab, recovery, reason);
    tab.recovering = promise;
    void promise.then(() => {
      if (tab.recovering === promise) tab.recovering = undefined;
      if (tab.recovery === recovery) tab.recovery = undefined;
    });
  }

  /** One reattach attempt after a non-user detach; restores domain state and replays only inflight read-only calls. */
  async #recover(tabId: number, tab: Tab, recovery: { cancelled: boolean }, reason: string): Promise<boolean> {
    const fail = (message: string): false => {
      this.#rejectInflight(tabId, message);
      if (this.#tabs.get(tabId) === tab && !this.#leaving.has(tabId)) this.#gone(tabId, message);
      return false;
    };
    if (recovery.cancelled) return false;
    const exists = await this.#chrome.tabs.get(tabId).then(
      () => true,
      () => false,
    );
    if (recovery.cancelled || this.#tabs.get(tabId) !== tab || this.#leaving.has(tabId)) {
      this.#rejectInflight(tabId, "The tab's debugger detached again during recovery.");
      return false;
    }
    if (!exists) return fail(detachReason(reason));
    try {
      await this.#attach(tabId);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return fail(`The tab could not be reattached (${detail}).`);
    }
    if (recovery.cancelled || this.#tabs.get(tabId) !== tab || this.#leaving.has(tabId)) {
      await this.#chrome.debugger.detach({ tabId }).catch(() => undefined);
      this.#rejectInflight(tabId, "The tab's debugger detached again during recovery.");
      return false;
    }
    for (const [domain, params] of [...tab.domains]) {
      if (recovery.cancelled || this.#tabs.get(tabId) !== tab) return false;
      await this.#trackedSend(tabId, { tabId }, `${domain}.enable`, params).catch(() => undefined);
    }
    if (!recovery.cancelled && this.#tabs.get(tabId) === tab) await this.#configureDownloads(tabId);
    for (const entry of this.#inflightFor(tabId).filter((e) => e.awaitingReplay && !e.settled)) {
      if (recovery.cancelled || this.#tabs.get(tabId) !== tab) return false;
      this.#issue(entry);
      await entry.finished;
    }
    return !recovery.cancelled && this.#tabs.get(tabId) === tab;
  }

  /** A tab id from Rei, which must be one Rei holds. */
  #own(value: unknown): number {
    const tabId = Number(value);
    if (!Number.isSafeInteger(tabId) || !this.#tabs.has(tabId))
      throw new RelayError("That tab is not one Rei opened or was lent.");
    return tabId;
  }

  #onEvent(source: DebuggeeTarget, method: string, params?: object): void {
    const tabId = source.tabId;
    if (tabId === undefined || !this.#tabs.has(tabId)) return;
    this.#emit({
      type: "tab.event",
      tabId: String(tabId),
      method,
      ...(params !== undefined ? { params } : {}),
      ...(source.sessionId ? { sessionId: source.sessionId } : {}),
    });
    const p = params as
      | {
          url?: string;
          guid?: string;
          suggestedFilename?: string;
          totalBytes?: number;
          frame?: { url?: string; parentId?: string };
        }
      | undefined;
    if ((method === "Page.downloadWillBegin" || method === "Browser.downloadWillBegin") && p?.url)
      this.#noteCdpDownload(tabId, {
        ...(p.guid ? { guid: p.guid } : {}),
        url: p.url,
        ...(p.suggestedFilename ? { suggestedFilename: p.suggestedFilename } : {}),
      });
    if (method === "Browser.downloadProgress" && p?.guid) {
      const entry = this.#cdpDownloads.find((d) => d.guid === p.guid);
      if (entry && typeof p.totalBytes === "number" && p.totalBytes > 0) entry.totalBytes = p.totalBytes;
    }
    if (method === "Page.frameNavigated" && p?.frame && !p.frame.parentId && !source.sessionId) {
      const tab = this.#tabs.get(tabId);
      if (tab && p.frame.url) tab.url = p.frame.url;
      // The main frame reached a blocked site (a redirect, a link): the tab goes.
      this.#closeIfBlocked(tabId, p.frame.url ?? "");
    }
  }

  #noteCdpDownload(tabId: number, info: { guid?: string; url: string; suggestedFilename?: string }): void {
    const now = this.#now();
    this.#cdpDownloads = this.#cdpDownloads.filter((d) => now - d.at < MATCH_MS);
    const existing = info.guid ? this.#cdpDownloads.find((d) => d.tabId === tabId && d.guid === info.guid) : undefined;
    if (existing) {
      existing.url = info.url;
      if (info.suggestedFilename) existing.suggestedFilename = info.suggestedFilename;
      existing.at = now;
      return;
    }
    this.#cdpDownloads.push({
      tabId,
      ...(info.guid ? { guid: info.guid } : {}),
      url: info.url,
      ...(info.suggestedFilename ? { suggestedFilename: info.suggestedFilename } : {}),
      at: now,
    });
  }

  /** Attach Chrome's download behavior for a newly held tab: save directly to Rei Link's staging folder, with events. */
  async #configureDownloads(tabId: number): Promise<void> {
    const downloadPath = this.#downloadDir;
    if (!downloadPath) return;
    try {
      await this.#chrome.debugger.sendCommand({ tabId }, "Browser.setDownloadBehavior", {
        behavior: "allow",
        downloadPath,
        eventsEnabled: true,
      });
    } catch {
      await this.#chrome.debugger
        .sendCommand({ tabId }, "Page.setDownloadBehavior", { behavior: "allow", downloadPath })
        .catch(() => undefined);
    }
  }

  /** When the last Rei tab releases, stop redirecting profile-wide downloads into the hidden staging folder. */
  async #resetDownloadBehavior(tabId: number): Promise<void> {
    try {
      await this.#chrome.debugger.sendCommand({ tabId }, "Browser.setDownloadBehavior", { behavior: "default" });
    } catch {
      await this.#chrome.debugger
        .sendCommand({ tabId }, "Page.setDownloadBehavior", { behavior: "default" })
        .catch(() => undefined);
    }
  }

  async #onCreated(tab: ChromeTab): Promise<void> {
    const opener = tab.openerTabId;
    const tabId = tab.id;
    if (tabId === undefined || opener === undefined || !this.#tabs.has(opener) || this.#tabs.has(tabId)) return;
    const url = tab.pendingUrl ?? tab.url ?? "";
    // A popup to a restricted or foreign extension page is not Rei's: skip it before Chrome refuses the attach.
    if (restrictedSchemeOf(url)) return;
    try {
      await this.#attach(tabId);
    } catch {
      return;
    }
    this.#tabs.set(tabId, { lent: false, url, actedAt: this.#now(), takeover: false, domains: new Map() });
    await this.#group(tabId, tab.windowId);
    await this.#configureDownloads(tabId);
    this.#emit({
      type: "tab.opened",
      tabId: String(tabId),
      url,
      title: tab.title ?? "",
      openerTabId: String(opener),
    });
  }

  #onDownload(item: DownloadItem): void {
    const matched = this.#matchDownload(item, this.#now());
    if (!matched) {
      if (this.#downloadDir) this.#strayDownloads.add(item.id);
      return;
    }
    const tabId = matched.tabId;
    const name =
      baseName(item.filename) || matched.suggestedFilename || nameFromUrl(item.finalUrl ?? item.url) || "download";
    const totalBytes = item.totalBytes > 0 ? item.totalBytes : (matched.totalBytes ?? 0);
    this.#downloads.set(item.id, tabId);
    this.#downloadMeta.set(item.id, { tabId, name, totalBytes });
    void this.#chrome.storage.session.set({ [`${DOWNLOAD_KEY}${item.id}`]: tabId });
    this.#emit({
      type: "download.started",
      tabId: String(tabId),
      downloadId: item.id,
      name,
      totalBytes,
    });
  }

  /** Multi-signal attribution: CDP download event, then referrer tab, then takeover tab, then recent action. */
  #matchDownload(
    item: DownloadItem,
    now: number,
  ): { tabId: number; suggestedFilename?: string; totalBytes?: number } | undefined {
    this.#cdpDownloads = this.#cdpDownloads.filter((d) => now - d.at < MATCH_MS);
    const itemName = baseName(item.filename);
    const urls = new Set([item.url, item.finalUrl].filter((u): u is string => !!u));
    let found = -1;
    if (item.guid) found = this.#cdpDownloads.findIndex((d) => d.guid === item.guid);
    if (found < 0) {
      for (let i = this.#cdpDownloads.length - 1; i >= 0; i--) {
        const entry = this.#cdpDownloads[i]!;
        if (urls.has(entry.url) || (itemName !== "" && entry.suggestedFilename === itemName)) {
          found = i;
          break;
        }
      }
    }
    if (found >= 0) {
      const [entry] = this.#cdpDownloads.splice(found, 1);
      return {
        tabId: entry!.tabId,
        ...(entry!.suggestedFilename ? { suggestedFilename: entry!.suggestedFilename } : {}),
        ...(entry!.totalBytes ? { totalBytes: entry!.totalBytes } : {}),
      };
    }
    const referrer = item.referrer?.trim();
    if (referrer) {
      const exact = [...this.#tabs]
        .filter(([, tab]) => tab.url === referrer)
        .sort((a, b) => b[1].actedAt - a[1].actedAt)[0];
      if (exact) return { tabId: exact[0] };
      const origin = originOf(referrer);
      if (origin) {
        const byReferrer = [...this.#tabs]
          .filter(([, tab]) => originOf(tab.url) === origin)
          .sort((a, b) => b[1].actedAt - a[1].actedAt)[0];
        if (byReferrer) return { tabId: byReferrer[0] };
      }
    }
    const takeover = [...this.#tabs].filter(([, tab]) => tab.takeover).sort((a, b) => b[1].actedAt - a[1].actedAt)[0];
    if (takeover) return { tabId: takeover[0] };
    // No signal named it: the tab Rei acted in last, if that was a moment ago.
    const recent = [...this.#tabs]
      .filter(([, tab]) => now - tab.actedAt < FALLBACK_MS)
      .sort((a, b) => b[1].actedAt - a[1].actedAt);
    return recent[0] ? { tabId: recent[0][0] } : undefined;
  }

  async #onDownloadChanged(delta: {
    id: number;
    state?: { current?: string };
    error?: { current?: string };
  }): Promise<void> {
    const state = delta.state?.current;
    if (state !== "complete" && state !== "interrupted") return;
    let tabId = this.#downloads.get(delta.id);
    let fromStorage = false;
    if (tabId === undefined) {
      const key = `${DOWNLOAD_KEY}${delta.id}`;
      const stored = await this.#chrome.storage.session.get([key]);
      const value = stored[key];
      if (typeof value === "number") {
        tabId = value;
        fromStorage = true;
      }
    }
    const meta = this.#downloadMeta.get(delta.id);
    const stray = this.#strayDownloads.delete(delta.id);
    this.#downloads.delete(delta.id);
    this.#downloadMeta.delete(delta.id);
    void this.#chrome.storage.session.remove([`${DOWNLOAD_KEY}${delta.id}`]);
    if (tabId === undefined) {
      if (!stray) return;
      const [item] = await this.#chrome.downloads.search({ id: delta.id });
      const path = item?.filename ?? "";
      if (state !== "complete" || !this.#downloadDir || !isInsideDir(path, this.#downloadDir)) return;
      this.#emit({
        type: "download.orphan",
        downloadId: delta.id,
        name: baseName(path) || item?.url?.split("/").pop() || "download",
        path,
      });
      return;
    }
    // A mapping restored from session storage only exists for Rei-attributed downloads; after an MV3 worker restart
    // #tabs is empty until the server reopens tabs, but the download event must still reach the server.
    if (!fromStorage && !this.#tabs.has(tabId)) return;
    const [item] = await this.#chrome.downloads.search({ id: delta.id });
    const name =
      (item && baseName(item.filename)) || meta?.name || (item && nameFromUrl(item.finalUrl ?? item.url)) || "download";
    const size =
      item?.fileSize && item.fileSize > 0
        ? item.fileSize
        : item?.totalBytes && item.totalBytes > 0
          ? item.totalBytes
          : (meta?.totalBytes ?? 0);
    const error = state === "interrupted" ? (delta.error?.current ?? item?.error ?? "Download interrupted") : undefined;
    this.#emit({
      type: "download",
      tabId: String(tabId),
      downloadId: delta.id,
      state,
      name,
      size,
      mediaType: item?.mime || "application/octet-stream",
      path: item?.filename ?? "",
      ...(error ? { error } : {}),
    });
  }

  #closeIfBlocked(tabId: number, url: string): void {
    const blocked = this.#blockedBy(url);
    if (!blocked || !this.#tabs.has(tabId)) return;
    void this.#release(tabId, `${blocked} is one of the sites the owner keeps from Rei, so the tab was closed.`, false);
  }

  /** Lets go of a tab: an opened one closes, a lent one is detached and ungrouped. `reason`: tell Rei why. */
  async #release(tabId: number, reason: string | undefined, keepOpen: boolean): Promise<void> {
    const tab = this.#tabs.get(tabId);
    if (!tab) return;
    this.#tabs.delete(tabId);
    this.#rejectInflight(tabId, "The tab was released.");
    this.#leaving.add(tabId);
    try {
      if (this.#tabs.size === 0 && this.#downloadDir) await this.#resetDownloadBehavior(tabId);
      await this.#chrome.debugger.detach({ tabId }).catch(() => undefined);
      if (tab.lent || keepOpen) await this.#chrome.tabs.ungroup(tabId).catch(() => undefined);
      else await this.#chrome.tabs.remove(tabId).catch(() => undefined);
    } finally {
      this.#leaving.delete(tabId);
    }
    if (reason) this.#emit({ type: "tab.closed", tabId: String(tabId), reason });
  }

  /** Chrome or the owner ended the tab or its debugger session. */
  #gone(tabId: number | undefined, reason: string): void {
    if (tabId === undefined || this.#leaving.has(tabId) || !this.#tabs.delete(tabId)) return;
    this.#emit({ type: "tab.closed", tabId: String(tabId), reason });
  }

  async #group(tabId: number, windowId: number): Promise<void> {
    try {
      const groupId = await this.#chrome.tabs.group({ tabIds: tabId, createProperties: { windowId } });
      await this.#chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: "blue" });
    } catch {
      // A popup window cannot hold groups; the tab is still Rei's.
    }
  }

  /** The blocked entry `url` falls under, or undefined. */
  #blockedBy(url: string): string | undefined {
    const host = hostOf(url);
    if (host === "") return undefined;
    return this.#blocked.find((b) => host === b || host.endsWith(`.${b}`));
  }
}

const detachReason = (reason: string): string =>
  reason === "canceled_by_user" ? "The owner stopped Rei's debugging of the tab." : "The tab's debugger detached.";

/** The restricted URL scheme `url` starts with (with ASCII whitespace/control characters removed), or undefined. */
function restrictedSchemeOf(url: string): string | undefined {
  let cleaned = "";
  for (let i = 0; i < url.length; i++) {
    if (url.charCodeAt(i) > 0x20) cleaned += url[i];
  }
  const match = RESTRICTED_SCHEME.exec(cleaned);
  return match ? match[0].toLowerCase() : undefined;
}

/** Chrome treats `about:blank#...` as a silent no-op navigation; drop that fragment before Page.navigate. */
function normalizeNavigateUrl(url: string): string {
  return /^\s*about:blank#/i.test(url) ? "about:blank" : url;
}

/** True for the read-only CDP commands safe to replay after a reattach: domain toggles, getters and inspection. */
function isReplayable(method: string): boolean {
  if (REPLAYABLE_EXACT.has(method)) return true;
  const dot = method.indexOf(".");
  if (dot < 1) return false;
  const command = method.slice(dot + 1);
  return command === "enable" || command === "disable" || command.startsWith("get");
}

const size = (p: Record<string, unknown>): { width?: number; height?: number } => {
  const w = Number(p.width);
  const h = Number(p.height);
  return { ...(w > 0 ? { width: Math.round(w) } : {}), ...(h > 0 ? { height: Math.round(h) } : {}) };
};

/** The host of a URL, or of a bare host entry; "" when there is none. */
function hostOf(value: string): string {
  const text = value.trim().toLowerCase();
  if (text === "") return "";
  try {
    return new URL(text.includes("://") ? text : `http://${text}`).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return "";
  }
}

const baseName = (path: string): string => path.split(/[\\/]/).pop() || path;

/** True when `path` is strictly inside `directory` (so a stray download in staging is the one to rescue). */
function isInsideDir(path: string, directory: string): boolean {
  const root = directory.replace(/[\\/]+$/, "");
  if (root === "") return false;
  return path !== root && (path.startsWith(`${root}/`) || path.startsWith(`${root}\\`));
}

function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

function nameFromUrl(url: string): string {
  try {
    const part = new URL(url).pathname.split("/").filter(Boolean).pop() ?? "";
    return decodeURIComponent(part);
  } catch {
    return "";
  }
}
