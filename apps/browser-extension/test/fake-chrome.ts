// A fake of the extension APIs the relay uses: tabs and windows in memory, a debugger that records commands, and
// events the test fires by hand.
import type {
  ChromeApi,
  ChromeEvent,
  ChromeGroup,
  ChromeNotificationOptions,
  ChromeTab,
  ChromeWindow,
  DebuggeeTarget,
  DownloadDelta,
  DownloadItem,
  ExecuteScriptInjection,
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
  readonly groupDetails = new Map<number, ChromeGroup>();
  readonly groupMoves: { groupId: number; windowId?: number; index: number }[] = [];
  readonly windowsById = new Map<number, ChromeWindow>();
  readonly windowSizes = new Map<number, { width?: number; height?: number }>();
  readonly downloadsById = new Map<number, DownloadItem>();
  readonly store = new Map<string, unknown>();
  readonly sessionStore = new Map<string, unknown>();
  readonly notificationCalls: { id: string; options: ChromeNotificationOptions }[] = [];
  readonly notificationsById = new Map<string, ChromeNotificationOptions>();
  readonly clearedNotifications: string[] = [];
  readonly scriptingCalls: ExecuteScriptInjection[] = [];
  readonly alarmCalls: { name: string; info: { delayInMinutes?: number; periodInMinutes?: number } }[] = [];
  readonly alarms = new Map<string, { name: string; scheduledTime?: number; periodInMinutes?: number }>();
  readonly clearedAlarms: string[] = [];
  readonly badgeTexts: { text: string; tabId?: number }[] = [];
  readonly badgeColors: { color: string; tabId?: number }[] = [];
  badgeText = "";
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
  #activeWindow = 1;

  readonly onEvent = new FakeEvent<(source: DebuggeeTarget, method: string, params?: object) => void>();
  readonly onDetach = new FakeEvent<(source: DebuggeeTarget, reason: string) => void>();
  readonly onCreated = new FakeEvent<(tab: ChromeTab) => void>();
  readonly onRemoved = new FakeEvent<(tabId: number) => void>();
  readonly onUpdated = new FakeEvent<
    (
      tabId: number,
      change: { url?: string; status?: string; groupId?: number; pinned?: boolean; muted?: boolean },
      tab: ChromeTab,
    ) => void
  >();
  readonly onActivated = new FakeEvent<(info: { tabId: number; windowId: number }) => void>();
  readonly onNotificationClicked = new FakeEvent<(id: string) => void>();
  readonly onAlarm = new FakeEvent<(alarm: { name: string }) => void>();
  readonly onDownloadCreated = new FakeEvent<(item: DownloadItem) => void>();
  readonly onDownloadChanged = new FakeEvent<(delta: DownloadDelta) => void>();
  readonly onBeforeRequest = new FakeWebRequestEvent();
  readonly onCompleted = new FakeWebRequestEvent();
  readonly onErrorOccurred = new FakeWebRequestEvent();

  constructor() {
    this.windowsById.set(1, { id: 1, focused: true });
  }

  /** A tab the owner has open. */
  ownerTab(url: string, title = "", options: { windowId?: number; pinned?: boolean } = {}): ChromeTab {
    const windowId = options.windowId ?? 1;
    if (!this.windowsById.has(windowId)) this.windowsById.set(windowId, { id: windowId });
    for (const other of this.tabsById.values()) if (other.windowId === windowId) other.active = false;
    const id = this.#nextTab++;
    const tab: ChromeTab = {
      id,
      windowId,
      url,
      title,
      groupId: -1,
      pinned: options.pinned === true,
      active: true,
      muted: false,
    };
    this.tabsById.set(id, tab);
    return tab;
  }

  fireAlarm(name: string): void {
    this.onAlarm.fire({ name });
  }

  fireNotificationClick(id: string): void {
    this.onNotificationClicked.fire(id);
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
        const named = params as { url?: unknown } | undefined;
        if (method === "Page.navigate" && typeof named?.url === "string") {
          const tab = this.tabsById.get(target.tabId!);
          if (tab) tab.url = named.url;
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
      create: async (data) => {
        const windowId = data.windowId ?? this.#activeWindow;
        if (!this.windowsById.has(windowId)) throw new Error(`No window with id: ${windowId}`);
        const id = this.#nextTab++;
        const tab: ChromeTab = {
          id,
          windowId,
          url: data.url ?? "",
          title: "",
          groupId: -1,
          pinned: data.pinned === true,
          active: false,
          muted: false,
        };
        if (data.active !== false) {
          for (const other of this.tabsById.values()) if (other.windowId === windowId) other.active = false;
          tab.active = true;
        }
        this.tabsById.set(id, tab);
        this.onCreated.fire(tab);
        return tab;
      },
      update: async (tabId, props) => {
        const tab = this.tabsById.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}`);
        if (props.muted !== undefined) tab.muted = props.muted;
        if (props.pinned !== undefined) tab.pinned = props.pinned;
        if (props.active === true) {
          for (const other of this.tabsById.values()) if (other.windowId === tab.windowId) other.active = false;
          tab.active = true;
          this.onActivated.fire({ tabId, windowId: tab.windowId });
        }
        this.onUpdated.fire(tabId, props, tab);
        return tab;
      },
      remove: async (tabId) => {
        if (!this.tabsById.delete(tabId)) throw new Error(`No tab with id: ${tabId}`);
        this.attached.delete(tabId);
        this.groups.delete(tabId);
        this.onRemoved.fire(tabId);
      },
      query: async (info = {}) => {
        let tabs = [...this.tabsById.values()];
        const windowId =
          info.windowId ?? (info.currentWindow || info.lastFocusedWindow ? this.#activeWindow : undefined);
        if (windowId !== undefined) tabs = tabs.filter((tab) => tab.windowId === windowId);
        if (info.active !== undefined) tabs = tabs.filter((tab) => Boolean(tab.active) === info.active);
        if (info.pinned !== undefined) tabs = tabs.filter((tab) => Boolean(tab.pinned) === info.pinned);
        if (info.groupId !== undefined) tabs = tabs.filter((tab) => tab.groupId === info.groupId);
        return tabs;
      },
      group: async ({ tabIds, groupId, createProperties }) => {
        const ids = [tabIds].flat();
        let id = groupId;
        if (id === undefined) {
          id = this.#nextGroup++;
          const windowId = createProperties?.windowId ?? this.tabsById.get(ids[0] ?? -1)?.windowId;
          this.groupDetails.set(id, { id, windowId, title: "", color: "grey", collapsed: false });
        }
        for (const t of ids) {
          const tab = this.tabsById.get(t);
          if (!tab) continue;
          this.groups.set(t, id);
          tab.groupId = id;
          this.onUpdated.fire(t, { groupId: id }, tab);
        }
        return id;
      },
      ungroup: async (tabIds) => {
        for (const t of [tabIds].flat()) {
          this.groups.delete(t);
          const tab = this.tabsById.get(t);
          if (tab) {
            tab.groupId = -1;
            this.onUpdated.fire(t, { groupId: -1 }, tab);
          }
        }
      },
      onCreated: this.onCreated,
      onRemoved: this.onRemoved,
      onUpdated: this.onUpdated,
      onActivated: this.onActivated,
    },
    tabGroups: {
      update: async (groupId, props) => {
        const group = this.groupDetails.get(groupId) ?? { id: groupId };
        Object.assign(group, props);
        this.groupDetails.set(groupId, group);
        return group;
      },
      get: async (groupId) => {
        const group = this.groupDetails.get(groupId);
        if (!group) throw new Error(`No group with id: ${groupId}`);
        return { ...group };
      },
      move: async (groupId, props) => {
        this.groupMoves.push({ groupId, ...props });
        const group = this.groupDetails.get(groupId);
        if (group && props.windowId !== undefined) group.windowId = props.windowId;
        return {};
      },
    },
    windows: {
      create: async (data) => {
        const windowId = this.#nextWindow++;
        const win: ChromeWindow = { id: windowId, focused: data.focused === true };
        this.windowsById.set(windowId, win);
        const id = this.#nextTab++;
        const tab: ChromeTab = {
          id,
          windowId,
          url: data.url ?? "about:blank",
          title: "",
          groupId: -1,
          pinned: false,
          active: true,
          muted: false,
        };
        this.tabsById.set(id, tab);
        this.windowSizes.set(windowId, { width: data.width, height: data.height });
        if (data.focused === true) this.#activeWindow = windowId;
        this.onCreated.fire(tab);
        return { id: windowId, tabs: [tab] };
      },
      update: async (windowId, info) => {
        if (info.width !== undefined || info.height !== undefined)
          this.windowSizes.set(windowId, { width: info.width, height: info.height });
        const win = this.windowsById.get(windowId);
        if (win && info.focused !== undefined) {
          for (const other of this.windowsById.values()) other.focused = false;
          win.focused = info.focused;
          if (info.focused) this.#activeWindow = windowId;
        }
        return {};
      },
      getLastFocused: async () => {
        const win = this.windowsById.get(this.#activeWindow);
        if (!win) throw new Error("No window available");
        return {
          ...win,
          tabs: [...this.tabsById.values()].filter((tab) => tab.windowId === win.id),
        };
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
    notifications: {
      create: async (id, options) => {
        this.notificationCalls.push({ id, options });
        this.notificationsById.set(id, options);
        return id;
      },
      clear: async (id) => {
        this.clearedNotifications.push(id);
        return this.notificationsById.delete(id);
      },
      onClicked: this.onNotificationClicked,
    },
    scripting: {
      executeScript: async (injection) => {
        this.scriptingCalls.push(injection);
        return [];
      },
    },
    alarms: {
      create: async (name, info) => {
        this.alarmCalls.push({ name, info });
        this.alarms.set(name, { name, periodInMinutes: info.periodInMinutes });
      },
      get: async (name) => this.alarms.get(name),
      clear: async (name) => {
        this.clearedAlarms.push(name);
        return this.alarms.delete(name);
      },
      onAlarm: this.onAlarm,
    },
    action: {
      setBadgeText: async (details) => {
        this.badgeTexts.push(details);
        if (details.tabId === undefined) this.badgeText = details.text;
      },
      setBadgeBackgroundColor: async (details) => {
        this.badgeColors.push(details);
      },
    },
    runtime: { getURL: (path) => `chrome-extension://fake/${path}` },
  };
}
