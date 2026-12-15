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
}

export interface ChromeWindow {
  id?: number;
  tabs?: ChromeTab[];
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
    remove(tabId: number): Promise<void>;
    query(info: { active?: boolean; currentWindow?: boolean }): Promise<ChromeTab[]>;
    group(options: {
      tabIds: number | number[];
      groupId?: number;
      createProperties?: { windowId?: number };
    }): Promise<number>;
    ungroup(tabIds: number | number[]): Promise<void>;
    onCreated: ChromeEvent<(tab: ChromeTab) => void>;
    onRemoved: ChromeEvent<(tabId: number) => void>;
    onUpdated: ChromeEvent<(tabId: number, change: { url?: string; groupId?: number }, tab: ChromeTab) => void>;
  };
  tabGroups: {
    update(groupId: number, props: { title?: string; color?: string; collapsed?: boolean }): Promise<unknown>;
  };
  windows: {
    create(data: {
      url?: string;
      width?: number;
      height?: number;
      focused?: boolean;
      type?: "normal";
    }): Promise<ChromeWindow>;
    update(windowId: number, info: { width?: number; height?: number; state?: "normal" }): Promise<unknown>;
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
}
