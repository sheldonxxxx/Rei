// A fake of the extension APIs the relay uses: tabs and windows in memory, a debugger that records commands, and
// events the test fires by hand.
import type {
  ChromeApi,
  ChromeEvent,
  ChromeTab,
  DebuggeeTarget,
  DownloadDelta,
  DownloadItem,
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

export class FakeChrome {
  readonly tabsById = new Map<number, ChromeTab>();
  readonly attached = new Set<number>();
  readonly sent: { target: DebuggeeTarget; method: string; params?: object }[] = [];
  readonly groups = new Map<number, number>();
  readonly windowSizes = new Map<number, { width?: number; height?: number }>();
  readonly downloadsById = new Map<number, DownloadItem>();
  readonly store = new Map<string, unknown>();
  /** Tabs whose attach fails (another debugger holds them). */
  readonly refuseAttach = new Set<number>();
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

  /** A tab the owner has open. */
  ownerTab(url: string, title = ""): ChromeTab {
    const tab = { id: this.#nextTab++, windowId: 1, url, title };
    this.tabsById.set(tab.id, tab);
    return tab;
  }

  readonly api: ChromeApi = {
    debugger: {
      attach: async (target) => {
        if (this.refuseAttach.has(target.tabId!)) throw new Error("Another debugger is already attached");
        this.attached.add(target.tabId!);
      },
      detach: async (target) => {
        this.attached.delete(target.tabId!);
      },
      sendCommand: async (target, method, params) => {
        if (!this.attached.has(target.tabId!)) throw new Error("Debugger is not attached to the tab");
        this.sent.push({ target, method, ...(params ? { params } : {}) });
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
    },
  };
}
