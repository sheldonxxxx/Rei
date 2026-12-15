// The part of the extension APIs the relay uses, typed here so the code takes them as an argument (the service worker
// passes `chrome`; the tests pass a fake). Chrome's own declarations are not a dependency.

export interface DebuggeeTarget {
  tabId?: number;
  /** A child session of the tab (an out-of-process frame, a worker), Chrome 125 and later. */
  sessionId?: string;
}

export interface ChromeEvent<L extends (...args: never[]) => unknown> {
  addListener(listener: L): void;
  removeListener(listener: L): void;
}

export interface ChromeTab {
  id?: number;
  windowId: number;
  url?: string;
  pendingUrl?: string;
  title?: string;
  openerTabId?: number;
  groupId?: number;
  pinned?: boolean;
  active?: boolean;
  muted?: boolean;
  mutedInfo?: { muted: boolean };
  status?: string;
}

export interface ChromeGroup {
  id: number;
  windowId?: number;
  title?: string;
  color?: string;
  collapsed?: boolean;
}

export interface ChromeWindow {
  id?: number;
  focused?: boolean;
  tabs?: ChromeTab[];
}

export interface ChromeNotificationOptions {
  type: "basic";
  iconUrl: string;
  title: string;
  message: string;
  priority?: number;
  requireInteraction?: boolean;
}

export interface ExecuteScriptInjection {
  target: { tabId: number; allFrames?: boolean };
  world?: "ISOLATED" | "MAIN";
  func: (...args: never[]) => unknown;
  args?: unknown[];
}

export interface DownloadItem {
  id: number;
  /** CDP's download guid, when Chrome provides it for matching. */
  guid?: string;
  url: string;
  finalUrl?: string;
  referrer?: string;
  /** The absolute path of the file on disk; empty until Chrome picks it. */
  filename: string;
  mime: string;
  totalBytes: number;
  fileSize?: number;
  startTime?: string;
  state?: "in_progress" | "interrupted" | "complete";
  error?: string;
}

export interface DownloadDelta {
  id: number;
  state?: { current?: string; previous?: string };
  filename?: { current?: string };
  error?: { current?: string };
  totalBytes?: { current?: number };
}

export interface StorageArea {
  get(keys: string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string[]): Promise<void>;
}

export interface WebRequestDetails {
  requestId: string;
  tabId: number;
  type?: string;
  url?: string;
}

export interface WebRequestFilter {
  urls: string[];
}

export interface WebRequestEvent {
  addListener(listener: (details: WebRequestDetails) => void, filter: WebRequestFilter): void;
  removeListener(listener: (details: WebRequestDetails) => void): void;
}

export interface ChromeApi {
  debugger: {
    attach(target: DebuggeeTarget, version: string): Promise<void>;
    detach(target: DebuggeeTarget): Promise<void>;
    sendCommand(target: DebuggeeTarget, method: string, params?: object): Promise<unknown>;
    onEvent: ChromeEvent<(source: DebuggeeTarget, method: string, params?: object) => void>;
    onDetach: ChromeEvent<(source: DebuggeeTarget, reason: string) => void>;
  };
  tabs: {
    get(tabId: number): Promise<ChromeTab>;
    create(data: {
      windowId?: number;
      url?: string;
      active?: boolean;
      index?: number;
      pinned?: boolean;
    }): Promise<ChromeTab>;
    update(tabId: number, props: { muted?: boolean; pinned?: boolean; active?: boolean }): Promise<ChromeTab>;
    remove(tabId: number): Promise<void>;
    query(info: {
      active?: boolean;
      currentWindow?: boolean;
      windowId?: number;
      pinned?: boolean;
      groupId?: number;
      lastFocusedWindow?: boolean;
    }): Promise<ChromeTab[]>;
    group(options: {
      tabIds: number | number[];
      groupId?: number;
      createProperties?: { windowId?: number };
    }): Promise<number>;
    ungroup(tabIds: number | number[]): Promise<void>;
    onCreated: ChromeEvent<(tab: ChromeTab) => void>;
    onRemoved: ChromeEvent<(tabId: number) => void>;
    onUpdated: ChromeEvent<
      (
        tabId: number,
        change: { url?: string; status?: string; groupId?: number; pinned?: boolean; muted?: boolean },
        tab: ChromeTab,
      ) => void
    >;
    onActivated: ChromeEvent<(info: { tabId: number; windowId: number }) => void>;
  };
  tabGroups: {
    update(groupId: number, props: { title?: string; color?: string; collapsed?: boolean }): Promise<unknown>;
    get(groupId: number): Promise<ChromeGroup>;
    move(groupId: number, props: { windowId?: number; index: number }): Promise<unknown>;
  };
  windows: {
    create(data: {
      url?: string;
      width?: number;
      height?: number;
      focused?: boolean;
      type?: "normal";
    }): Promise<ChromeWindow>;
    update(
      windowId: number,
      info: { width?: number; height?: number; state?: "normal"; focused?: boolean },
    ): Promise<unknown>;
    getLastFocused(filter?: { windowTypes?: string[] }): Promise<ChromeWindow>;
  };
  downloads: {
    search(query: { id: number }): Promise<DownloadItem[]>;
    onCreated: ChromeEvent<(item: DownloadItem) => void>;
    onChanged: ChromeEvent<(delta: DownloadDelta) => void>;
  };
  storage: {
    local: StorageArea;
    session: StorageArea;
  };
  webRequest: {
    onBeforeRequest: WebRequestEvent;
    onCompleted: WebRequestEvent;
    onErrorOccurred: WebRequestEvent;
  };
  notifications: {
    create(id: string, options: ChromeNotificationOptions): Promise<unknown>;
    clear(id: string): Promise<unknown>;
    onClicked: ChromeEvent<(id: string) => void>;
  };
  scripting: {
    executeScript(injection: ExecuteScriptInjection): Promise<unknown>;
  };
  alarms: {
    create(name: string, info: { delayInMinutes?: number; periodInMinutes?: number }): Promise<unknown>;
    get(name: string): Promise<{ name: string; scheduledTime?: number; periodInMinutes?: number } | undefined>;
    clear(name: string): Promise<unknown>;
    onAlarm: ChromeEvent<(alarm: { name: string }) => void>;
  };
  action: {
    setBadgeText(details: { text: string; tabId?: number }): Promise<unknown>;
    setBadgeBackgroundColor(details: { color: string; tabId?: number }): Promise<unknown>;
  };
  runtime?: { getURL?(path: string): string };
}
