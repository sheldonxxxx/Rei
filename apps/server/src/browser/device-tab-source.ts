// The owner's browser on a linked device as a TabSource (ADR 0033, spec §4.5): tabs reached through the Rei extension
// over the device link's `browser` channel. Calls: `tab.open {url, width, height}` → `{tabId, url, title}`,
// `tab.close {tabId}`, `tab.resize {tabId, width, height}`, `tab.send {tabId, method, params?, sessionId?, background?}`
// → the CDP result (`background`: idle polling, not agent activity); `tab.adopt {}` → the tab the owner lent most
// recently, `{tabId, url, title}`. Events: `tab.event {tabId, method, params, sessionId?}`, `tab.opened {tabId, url, title, openerTabId}`,
// `tab.closed {tabId, reason}`, and `download` (handled by whoever subscribes to `onDownload`).
import type { DeviceEvent, DeviceLinks } from "../devices/links.ts";
import type { StagedFile } from "../storage/upload-spool.ts";
import type { OpenedTab, TabSize, TabSource } from "./tab-source.ts";

export const OFFLINE_REASON = "The device went offline";

/** A device download that just started, before its file arrives. */
export interface DeviceDownloadStart {
  tabId: string;
  downloadId?: string;
  name: string;
  totalBytes: number;
}

/** A file the owner's browser downloaded from a lent tab. `file`/`staged` is absent when it was too large or failed. */
export interface DeviceDownload {
  tabId: string;
  downloadId?: string;
  name: string;
  size: number;
  mediaType: string;
  /** Where the device saved it. */
  path: string;
  file?: Uint8Array;
  staged?: StagedFile;
  state?: "complete" | "interrupted";
  error?: string;
  /** Why the announced file did not arrive whole. */
  fileError?: string;
}

const CALL_MS = 30_000;
/** A CDP command can wait on the page (an action's own timeout is 30 s). */
const SEND_MS = 60_000;

type Listener<A extends unknown[]> = (...args: A) => void;

export class DeviceTabSource implements TabSource {
  readonly #links: DeviceLinks;
  readonly #deviceId: string;
  readonly #tabs = new Set<string>();
  readonly #events = new Set<Listener<[string, string, unknown, string | undefined]>>();
  readonly #opens = new Set<Listener<[OpenedTab, string]>>();
  readonly #closes = new Set<Listener<[string, string]>>();
  readonly #downloads = new Set<Listener<[DeviceDownload]>>();
  readonly #downloadStarts = new Set<Listener<[DeviceDownloadStart]>>();
  readonly #takeoverContinues = new Set<Listener<[string]>>();
  readonly #off: (() => void)[];

  constructor(links: DeviceLinks, deviceId: string) {
    this.#links = links;
    this.#deviceId = deviceId;
    this.#off = [
      links.onEvent(deviceId, "browser", (event) => this.#event(event)),
      links.onChange((id) => {
        if (id === deviceId && !links.online(deviceId)) this.#closeAll(OFFLINE_REASON);
      }),
    ];
  }

  async open(url: string, size: TabSize): Promise<OpenedTab> {
    const result = (await this.#call("tab.open", { url, width: size.width, height: size.height }, CALL_MS)) as {
      tabId?: unknown;
      url?: unknown;
      title?: unknown;
    };
    if (typeof result?.tabId !== "string") throw new Error("The browser did not open a tab.");
    this.#tabs.add(result.tabId);
    return {
      tabId: result.tabId,
      url: typeof result.url === "string" ? result.url : url,
      title: typeof result.title === "string" ? result.title : "",
    };
  }

  async adoptLent(): Promise<OpenedTab> {
    const result = (await this.#call("tab.adopt", {}, CALL_MS)) as { tabId?: unknown; url?: unknown; title?: unknown };
    if (typeof result?.tabId !== "string") throw new Error("The browser did not give a lent tab.");
    this.#tabs.add(result.tabId);
    return {
      tabId: result.tabId,
      url: typeof result.url === "string" ? result.url : "",
      title: typeof result.title === "string" ? result.title : "",
    };
  }

  async close(tabId: string): Promise<void> {
    this.#tabs.delete(tabId);
    await this.#call("tab.close", { tabId }, CALL_MS);
  }

  async resize(tabId: string, size: TabSize): Promise<void> {
    await this.#call("tab.resize", { tabId, width: size.width, height: size.height }, CALL_MS);
  }

  send(
    tabId: string,
    method: string,
    params?: object,
    sessionId?: string,
    options?: { background?: boolean },
  ): Promise<unknown> {
    return this.#call(
      "tab.send",
      {
        tabId,
        method,
        ...(params ? { params } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(options?.background ? { background: true } : {}),
      },
      SEND_MS,
    );
  }

  async setTakeover(
    tabId: string,
    active: boolean,
    details: { reason?: string | null; agent?: string } = {},
  ): Promise<void> {
    await this.#call(
      "tab.takeover",
      {
        tabId,
        active,
        ...(details.agent ? { agent: details.agent } : {}),
        ...(details.reason ? { reason: details.reason } : {}),
      },
      CALL_MS,
    );
  }

  onEvent(listener: (tabId: string, method: string, params: unknown, sessionId?: string) => void): () => void {
    this.#events.add(listener);
    return () => this.#events.delete(listener);
  }

  onOpened(listener: (tab: OpenedTab, openerTabId: string) => void): () => void {
    this.#opens.add(listener);
    return () => this.#opens.delete(listener);
  }

  onClosed(listener: (tabId: string, reason: string) => void): () => void {
    this.#closes.add(listener);
    return () => this.#closes.delete(listener);
  }

  onDownload(listener: (download: DeviceDownload) => void): () => void {
    this.#downloads.add(listener);
    return () => this.#downloads.delete(listener);
  }

  /** A download began in one of the device's tabs (for browser_wait(download=true)). */
  onDownloadStart(listener: (start: DeviceDownloadStart) => void): () => void {
    this.#downloadStarts.add(listener);
    return () => this.#downloadStarts.delete(listener);
  }

  /** The owner pressed Continue on the device's in-Chrome takeover card. */
  onTakeoverContinue(listener: (tabId: string) => void): () => void {
    this.#takeoverContinues.add(listener);
    return () => this.#takeoverContinues.delete(listener);
  }

  /** Tells Rei Link whether Library persistence succeeded so it can delete (or retain) its staging copy. */
  ackDownload(downloadId: string | number, saved: boolean): void {
    void this.#call("download.ack", { downloadId, saved }, 5_000).catch(() => undefined);
  }

  /** Stops listening; the tabs are left to their driver. */
  dispose(): void {
    for (const off of this.#off) off();
    this.#tabs.clear();
  }

  async #call(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    return this.#links.call(this.#deviceId, "browser", method, params, { timeoutMs });
  }

  #event({ event, file, staged, fileError }: DeviceEvent): void {
    if (typeof event !== "object" || event === null) return;
    const e = event as Record<string, unknown>;
    const tabId = typeof e.tabId === "string" ? e.tabId : undefined;
    if (!tabId) {
      void staged?.dispose().catch(() => undefined);
      return;
    }
    switch (e.type) {
      case "tab.event":
        if (typeof e.method !== "string" || !this.#tabs.has(tabId)) return;
        for (const l of this.#events)
          l(tabId, e.method, e.params, typeof e.sessionId === "string" ? e.sessionId : undefined);
        return;
      case "tab.opened": {
        if (typeof e.openerTabId !== "string" || !this.#tabs.has(e.openerTabId)) return;
        this.#tabs.add(tabId);
        const tab = {
          tabId,
          url: typeof e.url === "string" ? e.url : "",
          title: typeof e.title === "string" ? e.title : "",
        };
        for (const l of this.#opens) l(tab, e.openerTabId);
        return;
      }
      case "tab.closed":
        if (!this.#tabs.delete(tabId)) return;
        for (const l of this.#closes) l(tabId, typeof e.reason === "string" ? e.reason : "closed");
        return;
      case "tab.takeoverContinue":
        if (!this.#tabs.has(tabId)) return;
        for (const l of this.#takeoverContinues) l(tabId);
        return;
      case "download.started": {
        if (!this.#tabs.has(tabId) || typeof e.name !== "string") return;
        const start: DeviceDownloadStart = {
          tabId,
          ...(e.downloadId !== undefined ? { downloadId: String(e.downloadId) } : {}),
          name: e.name,
          totalBytes: typeof e.totalBytes === "number" ? e.totalBytes : 0,
        };
        for (const l of this.#downloadStarts) l(start);
        return;
      }
      case "download": {
        if (!this.#tabs.has(tabId) || typeof e.name !== "string") {
          void staged?.dispose().catch(() => undefined);
          return;
        }
        const state = e.state === "interrupted" ? "interrupted" : e.state === "complete" ? "complete" : undefined;
        const error = typeof e.error === "string" ? e.error : typeof e.fileError === "string" ? e.fileError : undefined;
        const why = fileError ?? error ?? (state === "interrupted" ? "The download was interrupted." : undefined);
        const download: DeviceDownload = {
          tabId,
          ...(e.downloadId !== undefined ? { downloadId: String(e.downloadId) } : {}),
          name: e.name,
          size: typeof e.size === "number" ? e.size : (staged?.size ?? file?.length ?? 0),
          mediaType: typeof e.mediaType === "string" ? e.mediaType : "application/octet-stream",
          path: typeof e.path === "string" ? e.path : "",
          ...(state ? { state } : {}),
          ...(file ? { file } : {}),
          ...(staged ? { staged } : {}),
          ...(error ? { error } : {}),
          ...(why ? { fileError: why } : {}),
        };
        for (const l of this.#downloads) l(download);
        return;
      }
    }
  }

  #closeAll(reason: string): void {
    const tabs = [...this.#tabs];
    this.#tabs.clear();
    for (const tabId of tabs) for (const l of this.#closes) l(tabId, reason);
  }
}
