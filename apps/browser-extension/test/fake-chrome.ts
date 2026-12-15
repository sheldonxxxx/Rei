// A fake of the extension APIs the relay uses: tabs and windows in memory, a debugger that records commands, and
// events the test fires by hand.
import type {
  ChromeApi,
  ChromeEvent,
  ChromeTab,
  DebuggeeTarget,
  DownloadDelta,
  DownloadItem,
  WebRequestDetails,
  WebRequestEvent,
  WebRequestFilter,
} from "../src/chrome-api.ts";

export class FakeEvent<L extends (...args: never[]) => unknown> implements ChromeEvent<L> {
  readonly listeners = new Set<L>();
  addListener(listener: L): void {
    this.listeners.add(listener);
  }
  removeListener(listener: L): void {
    this.listeners.delete(listener);
  }
  fire(...args: Parameters<L>): void {
    for (const l of this.listeners) l(...args);
  }
}

export class FakeWebRequestEvent implements WebRequestEvent {
  readonly listeners = new Set<(details: WebRequestDetails) => void>();
  readonly filters: WebRequestFilter[] = [];
  addListener(listener: (details: WebRequestDetails) => void, filter: WebRequestFilter): void {
    this.filters.push(filter);
    this.listeners.add(listener);
  }
  removeListener(listener: (details: WebRequestDetails) => void): void {
    this.listeners.delete(listener);
  }
  fire(details: WebRequestDetails): void {
    for (const listener of this.listeners) listener(details);
  }
}

export class FakeChrome {
  readonly tabsById = new Map<number, ChromeTab>();
  readonly attached = new Set<number>();
  readonly sent: { target: DebuggeeTarget; method: string; params?: object }[] = [];
  readonly groups = new Map<number, number>();
  readonly windowSizes = new Map<number, { width?: number; height?: number }>();
  readonly downloadsById = new Map<number, DownloadItem>();
  readonly store = new Map<string, unknown>();
  readonly sessionStore = new Map<string, unknown>();
  /** Tabs whose attach fails (another debugger holds them). */
  readonly refuseAttach = new Set<number>();
  /** Tabs whose attach fails with a specific Chrome error message. */
  readonly attachErrors = new Map<number, string>();
  /** How many times attach was attempted for each tab. */
  readonly attachCalls = new Map<number, number>();
  /** Commands (`tabId:method`) whose next `sendCommand` stays pending until released; the key is consumed once. */
  readonly heldCommands = new Set<string>();
  /** Pending held commands, in the order they were sent, with their resolvers. */
  readonly pendingCommands: {
    target: DebuggeeTarget;
    method: string;
    params?: object;
    resolve(value: unknown): void;
    reject(error: unknown): void;
  }[] = [];
  /** Results returned for specific `tabId:method` commands. */
  readonly commandResults = new Map<string, unknown>();
  /** Error messages for specific `tabId:method` commands (one shot). */
  readonly commandErrors = new Map<string, string>();
  #nextTab = 100;
  #nextWindow = 10;
  #nextGroup = 1;

  readonly onEvent = new FakeEvent<(source: DebuggeeTarget, method: string, params?: object) => void>();
  readonly onDetach = new FakeEvent<(source: DebuggeeTarget, reason: string) => void>();
  readonly onCreated = new FakeEvent<(tab: ChromeTab) => void>();
  readonly onRemoved = new FakeEvent<(tabId: number) => void>();
  readonly onUpdated = new FakeEvent<
    (tabId: number, change: { url?: string; groupId?: number }, tab: ChromeTab) => void
  >();
  readonly onDownloadCreated = new FakeEvent<(item: DownloadItem) => void>();
  readonly onDownloadChanged = new FakeEvent<(delta: DownloadDelta) => void>();
  readonly onBeforeRequest = new FakeWebRequestEvent();
  readonly onCompleted = new FakeWebRequestEvent();
  readonly onErrorOccurred = new FakeWebRequestEvent();

  /** A tab the owner has open. */
  ownerTab(url: string, title = ""): ChromeTab {
    const tab = { id: this.#nextTab++, windowId: 1, url, title };
    this.tabsById.set(tab.id, tab);
    return tab;
  }

  /** Simulates Chrome detaching the debugger from a tab (without the extension calling `detach`). */
  detachDebugger(tabId: number, reason: string): void {
    this.attached.delete(tabId);
    this.onDetach.fire({ tabId }, reason);
  }

  /** Resolves every pending held command with `value` (or `{}` by default). */
  releaseHeld(value: unknown = {}): void {
    for (const pending of this.pendingCommands.splice(0)) pending.resolve(value);
  }

  readonly api: ChromeApi = {
    debugger: {
      attach: async (target) => {
        const tabId = target.tabId!;
        this.attachCalls.set(tabId, (this.attachCalls.get(tabId) ?? 0) + 1);
        const message = this.attachErrors.get(tabId);
        if (message) throw new Error(message);
        if (this.refuseAttach.has(tabId)) throw new Error("Another debugger is already attached");
        this.attached.add(tabId);
      },
      detach: async (target) => {
        this.attached.delete(target.tabId!);
      },
      sendCommand: async (target, method, params) => {
        if (!this.attached.has(target.tabId!)) throw new Error("Debugger is not attached to the tab");
        this.sent.push({ target, method, ...(params ? { params } : {}) });
        const key = `${target.tabId}:${method}`;
        const error = this.commandErrors.get(key);
        if (error) {
          this.commandErrors.delete(key);
          throw new Error(error);
        }
        if (this.heldCommands.delete(key)) {
          return new Promise((resolve, reject) => {
            this.pendingCommands.push({ target, method, ...(params ? { params } : {}), resolve, reject });
          });
        }
        if (this.commandResults.has(key)) return this.commandResults.get(key);
        return method === "Runtime.evaluate" ? { result: { value: 2 } } : undefined;
      },
      onEvent: this.onEvent,
      onDetach: this.onDetach,
    },
    tabs: {
      get: async (tabId) => {
        const tab = this.tabsById.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}`);
        return tab;
      },
      remove: async (tabId) => {
        if (!this.tabsById.delete(tabId)) throw new Error(`No tab with id: ${tabId}`);
        this.attached.delete(tabId);
        this.onRemoved.fire(tabId);
      },
      query: async () => [...this.tabsById.values()].slice(-1),
      group: async ({ tabIds }) => {
        const id = this.#nextGroup++;
        for (const t of [tabIds].flat()) this.groups.set(t, id);
        return id;
      },
      ungroup: async (tabIds) => {
        for (const t of [tabIds].flat()) {
          this.groups.delete(t);
          const tab = this.tabsById.get(t);
          if (tab) this.onUpdated.fire(t, { groupId: -1 }, tab);
        }
      },
      onCreated: this.onCreated,
      onRemoved: this.onRemoved,
      onUpdated: this.onUpdated,
    },
    tabGroups: { update: async () => ({}) },
    windows: {
      create: async (data) => {
        const windowId = this.#nextWindow++;
        const tab = { id: this.#nextTab++, windowId, url: data.url ?? "about:blank", title: "" };
        this.tabsById.set(tab.id, tab);
        this.windowSizes.set(windowId, { width: data.width, height: data.height });
        return { id: windowId, tabs: [tab] };
      },
      update: async (windowId, info) => {
        this.windowSizes.set(windowId, { width: info.width, height: info.height });
        return {};
      },
    },
    downloads: {
      search: async ({ id }) => {
        const item = this.downloadsById.get(id);
        return item ? [item] : [];
      },
      onCreated: this.onDownloadCreated,
      onChanged: this.onDownloadChanged,
    },
    storage: {
      local: {
        get: async (keys) =>
          Object.fromEntries(keys.filter((k) => this.store.has(k)).map((k) => [k, this.store.get(k)])),
        set: async (items) => {
          for (const [k, v] of Object.entries(items)) this.store.set(k, v);
        },
        remove: async (keys) => {
          for (const k of keys) this.store.delete(k);
        },
      },
      session: {
        get: async (keys) =>
          Object.fromEntries(keys.filter((k) => this.sessionStore.has(k)).map((k) => [k, this.sessionStore.get(k)])),
        set: async (items) => {
          for (const [k, v] of Object.entries(items)) this.sessionStore.set(k, v);
        },
        remove: async (keys) => {
          for (const k of keys) this.sessionStore.delete(k);
        },
      },
    },
    webRequest: {
      onBeforeRequest: this.onBeforeRequest,
      onCompleted: this.onCompleted,
      onErrorOccurred: this.onErrorOccurred,
    },
  };
}
