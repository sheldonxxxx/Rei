// A TabSource over a real Chromium, for the device CDP relay's opt-in test: each tab is a page target reached through
// its own per-target DevTools connection, as the Rei extension reaches a tab through chrome.debugger. Only page-level
// CDP goes over a tab's connection; opening, closing and resizing use the DevTools HTTP endpoint and a browser
// connection, standing in for chrome.tabs and chrome.windows.
import WebSocket from "ws";
import type { OpenedTab, TabSize, TabSource } from "../../src/browser/tab-source.ts";

interface Tab {
  ws: WebSocket;
  pending: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>;
  closing: boolean;
}

class CdpFailure extends Error {
  readonly code: number;
  constructor(message: string, code: number) {
    super(message);
    this.code = code;
  }
}

export class ChromiumTabSource implements TabSource {
  readonly #origin: string;
  readonly #tabs = new Map<string, Tab>();
  readonly #events = new Set<(tabId: string, method: string, params: unknown, sessionId?: string) => void>();
  readonly #closes = new Set<(tabId: string, reason: string) => void>();
  readonly #opens = new Set<(tab: OpenedTab, openerTabId: string) => void>();
  #browser: Promise<{ call: (method: string, params?: object) => Promise<unknown>; ws: WebSocket }> | undefined;
  #context: Promise<string> | undefined;
  readonly #proxy: string | undefined;
  readonly #rejectDownloadBehavior: boolean;
  #next = 0;
  readonly #lent: OpenedTab[] = [];

  /**
   * `endpoint`: the DevTools HTTP endpoint, such as http://127.0.0.1:9222. `proxy`: open the tabs in a browser context
   * that loads every page through this HTTP proxy (`127.0.0.1:8080`), so a test can serve any host on port 80.
   * `rejectDownloadBehavior`: behave like a real Chrome extension's `chrome.debugger`, which rejects
   * `Browser/Page.setDownloadBehavior` with "Not allowed".
   */
  constructor(endpoint: string, options: { proxy?: string; rejectDownloadBehavior?: boolean } = {}) {
    this.#origin = new URL(endpoint).origin;
    this.#proxy = options.proxy;
    this.#rejectDownloadBehavior = options.rejectDownloadBehavior === true;
  }

  async open(url: string, size: TabSize): Promise<OpenedTab> {
    const browser = await this.#browserConnection();
    let target: { id: string; webSocketDebuggerUrl: string };
    if (this.#proxy) {
      const proxyServer = this.#proxy;
      this.#context ??= browser
        .call("Target.createBrowserContext", { proxyServer, proxyBypassList: "<-loopback>" })
        .then((r) => (r as { browserContextId: string }).browserContextId);
      const browserContextId = await this.#context;
      const { targetId } = (await browser.call("Target.createTarget", { url: "about:blank", browserContextId })) as {
        targetId: string;
      };
      target = { id: targetId, webSocketDebuggerUrl: `ws://${new URL(this.#origin).host}/devtools/page/${targetId}` };
    } else {
      const res = await fetch(`${this.#origin}/json/new?about:blank`, { method: "PUT" });
      if (!res.ok) throw new Error(`json/new: HTTP ${res.status}`);
      target = (await res.json()) as { id: string; webSocketDebuggerUrl: string };
    }
    await this.#attach(target.id, target.webSocketDebuggerUrl);
    await this.resize(target.id, size);
    if (url !== "about:blank") await this.send(target.id, "Page.navigate", { url });
    return { tabId: target.id, url, title: "" };
  }

  /** Offers an already open tab to Rei, as the extension's "Lend this tab to Rei" does. */
  lend(tab: OpenedTab): void {
    this.#lent.push(tab);
  }

  async adoptLent(): Promise<OpenedTab> {
    const tab = this.#lent.pop();
    if (!tab) throw new Error("No tab is lent.");
    return tab;
  }

  /** Reaches a tab through its own page connection, as chrome.debugger reaches one tab. */
  async #attach(targetId: string, wsUrl: string): Promise<void> {
    const target = { id: targetId };
    const ws = new WebSocket(this.#local(wsUrl), { maxPayload: 256 * 1024 * 1024 });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    const tab: Tab = { ws, pending: new Map(), closing: false };
    this.#tabs.set(target.id, tab);
    ws.on("message", (data) => {
      const m = JSON.parse(data.toString()) as {
        id?: number;
        method?: string;
        params?: unknown;
        sessionId?: string;
        result?: unknown;
        error?: { code: number; message: string };
      };
      if (m.id !== undefined) {
        const waiter = tab.pending.get(m.id);
        tab.pending.delete(m.id);
        if (m.error) waiter?.reject(new CdpFailure(m.error.message, m.error.code));
        else waiter?.resolve(m.result);
        return;
      }
      if (m.method) for (const l of this.#events) l(target.id, m.method, m.params, m.sessionId);
    });
    ws.on("close", () => {
      this.#tabs.delete(target.id);
      for (const w of tab.pending.values()) w.reject(new Error("tab closed"));
      if (!tab.closing) for (const l of this.#closes) l(target.id, "detached");
    });
  }

  async close(tabId: string): Promise<void> {
    const tab = this.#tabs.get(tabId);
    if (tab) tab.closing = true;
    await fetch(`${this.#origin}/json/close/${tabId}`);
    if (tab && tab.ws.readyState !== WebSocket.CLOSED) await new Promise((r) => tab.ws.once("close", r));
  }

  async resize(tabId: string, size: TabSize): Promise<void> {
    const browser = await this.#browserConnection();
    const { windowId } = (await browser.call("Browser.getWindowForTarget", { targetId: tabId })) as {
      windowId: number;
    };
    await browser.call("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
    await browser.call("Browser.setWindowBounds", { windowId, bounds: size });
  }

  send(tabId: string, method: string, params?: object, sessionId?: string): Promise<unknown> {
    if (
      this.#rejectDownloadBehavior &&
      (method === "Browser.setDownloadBehavior" || method === "Page.setDownloadBehavior")
    )
      return Promise.reject(new Error("Not allowed"));
    const tab = this.#tabs.get(tabId);
    if (!tab) return Promise.reject(new Error("No tab with given id"));
    const id = ++this.#next;
    return new Promise((resolve, reject) => {
      tab.pending.set(id, { resolve, reject });
      tab.ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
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

  /** Test hook: emits a synthetic tab event as the extension does (for example net.quiet). */
  emit(tabId: string, method: string, params: unknown = {}, sessionId?: string): void {
    for (const listener of this.#events) listener(tabId, method, params, sessionId);
  }

  /** Closes every tab it opened and its browser connection. */
  async dispose(): Promise<void> {
    for (const tabId of [...this.#tabs.keys()]) await this.close(tabId).catch(() => undefined);
    const browser = await this.#browser?.catch(() => undefined);
    const context = await this.#context?.catch(() => undefined);
    if (browser && context)
      await browser.call("Target.disposeBrowserContext", { browserContextId: context }).catch(() => undefined);
    browser?.ws.close();
  }

  /** Chromium names itself in its URLs (a container's own host and port); the endpoint's origin is what reaches it. */
  #local(wsUrl: string): string {
    const url = new URL(wsUrl);
    const origin = new URL(this.#origin);
    url.host = origin.host;
    return url.href;
  }

  #browserConnection() {
    this.#browser ??= (async () => {
      const version = (await (await fetch(`${this.#origin}/json/version`)).json()) as { webSocketDebuggerUrl: string };
      const ws = new WebSocket(this.#local(version.webSocketDebuggerUrl));
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
      ws.on("message", (data) => {
        const m = JSON.parse(data.toString()) as {
          id?: number;
          method?: string;
          params?: { targetInfo?: { targetId: string; type: string; url: string; openerId?: string } };
          result?: unknown;
          error?: { message: string };
        };
        // A page in one of our tabs opened a tab: attach it the way the extension attaches a tab its tab opened.
        const info = m.params?.targetInfo;
        if (
          m.method === "Target.targetCreated" &&
          info?.type === "page" &&
          info.openerId &&
          this.#tabs.has(info.openerId)
        ) {
          const opener = info.openerId;
          void this.#attach(info.targetId, `ws://${new URL(this.#origin).host}/devtools/page/${info.targetId}`).then(
            () => {
              for (const l of this.#opens) l({ tabId: info.targetId, url: info.url, title: "" }, opener);
            },
          );
          return;
        }
        if (m.id === undefined) return;
        const waiter = pending.get(m.id);
        pending.delete(m.id);
        if (m.error) waiter?.reject(new Error(m.error.message));
        else waiter?.resolve(m.result);
      });
      let id = 0;
      const call = (method: string, params?: object) =>
        new Promise<unknown>((resolve, reject) => {
          const n = ++id;
          pending.set(n, { resolve, reject });
          ws.send(JSON.stringify({ id: n, method, params }));
        });
      await call("Target.setDiscoverTargets", { discover: true });
      return { call, ws };
    })();
    return this.#browser;
  }
}
