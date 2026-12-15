// Rei's agent tabs in the owner's Chrome: a muted, collapsed "Rei" group pinned right after the pinned tabs in the
// active window (or the separate-window placement). The group auto-collapses when the owner activates a tab outside
// it, and expands and unmutes when an active takeover starts.
import type { ChromeApi, ChromeTab } from "./chrome-api.ts";

export const GROUP_TITLE = "Rei";
export const GROUP_COLOR = "blue";
export type TabPlacement = "group" | "window";

export interface GroupPlacement {
  tabId: number;
  windowId: number;
  groupId: number;
}

export interface GroupOptions {
  collapse?: boolean;
  mute?: boolean;
  position?: boolean;
  expand?: boolean;
}

export class ReiTabGroups {
  readonly #chrome: ChromeApi;
  /** Known Rei groups by group id → the window they live in. */
  readonly #known = new Map<number, number>();

  constructor(chrome: ChromeApi) {
    this.#chrome = chrome;
  }

  /** The focused normal window, or undefined when Chrome has none. */
  async focusedWindowId(): Promise<number | undefined> {
    const win = await this.#chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => undefined);
    return win?.id;
  }

  /** Creates an inactive tab at the end of the pinned tabs in `windowId`, before grouping it. */
  async createTab(windowId: number): Promise<{ tabId: number; windowId: number }> {
    const tabs = await this.#chrome.tabs.query({ windowId }).catch(() => []);
    const pinned = tabs.filter((tab) => tab.pinned === true).length;
    const tab = await this.#chrome.tabs.create({
      windowId,
      url: "about:blank",
      active: false,
      index: pinned,
    });
    if (tab.id === undefined) throw new Error("Chrome did not create a tab.");
    return { tabId: tab.id, windowId: tab.windowId ?? windowId };
  }

  /**
   * Joins a tab to the Rei group in its window (reusing an existing "Rei" group), optionally positioning the group
   * right after pinned tabs and collapsing/muting it.
   */
  async addTab(tabId: number, windowId: number, options: GroupOptions = {}): Promise<number> {
    const groupId = await this.#join(tabId, windowId);
    if (options.position) {
      const tabs = await this.#chrome.tabs.query({ windowId }).catch(() => []);
      const pinned = tabs.filter((tab) => tab.pinned === true).length;
      await this.#chrome.tabGroups.move(groupId, { windowId, index: pinned }).catch(() => undefined);
    }
    if (options.collapse) await this.#chrome.tabGroups.update(groupId, { collapsed: true }).catch(() => undefined);
    if (options.expand) await this.#chrome.tabGroups.update(groupId, { collapsed: false }).catch(() => undefined);
    if (options.mute) await this.#muteGroup(groupId, windowId, true);
    return groupId;
  }

  /** True when this group is one of Rei's in `windowId` (or is titled "Rei"). */
  async isReiGroup(groupId: number, windowId: number): Promise<boolean> {
    if (this.#known.has(groupId)) {
      if (this.#known.get(groupId) === windowId) return true;
      const info = await this.#chrome.tabGroups.get(groupId).catch(() => undefined);
      if (!info || info.title !== GROUP_TITLE) {
        this.#known.delete(groupId);
        return false;
      }
      this.#known.set(groupId, info.windowId ?? windowId);
      return true;
    }
    const info = await this.#chrome.tabGroups.get(groupId).catch(() => undefined);
    if (info?.title !== GROUP_TITLE) return false;
    this.#known.set(groupId, info.windowId ?? windowId);
    return true;
  }

  /** Remembers a persisted group after a worker restart. */
  remember(groupId: number, windowId: number): void {
    this.#known.set(groupId, windowId);
  }

  owns(groupId: number): boolean {
    return this.#known.has(groupId);
  }

  /** Collapses every Rei group in the activated tab's window that does not contain the active tab. */
  async onActivated(info: { tabId: number; windowId: number }): Promise<void> {
    const active = await this.#chrome.tabs.get(info.tabId).catch(() => undefined);
    const activeGroup = active?.groupId ?? -1;
    const groups = new Set<number>();
    for (const [groupId, windowId] of this.#known) if (windowId === info.windowId) groups.add(groupId);
    const tabs = await this.#chrome.tabs.query({ windowId: info.windowId }).catch(() => []);
    for (const tab of tabs) {
      if (typeof tab.groupId === "number" && tab.groupId >= 0) groups.add(tab.groupId);
    }
    for (const groupId of groups) {
      if (groupId === activeGroup) continue;
      if (!(await this.isReiGroup(groupId, info.windowId))) continue;
      await this.#chrome.tabGroups.update(groupId, { collapsed: true }).catch(() => undefined);
      await this.#muteGroup(groupId, info.windowId, true);
    }
  }

  /** Expands and unmutes the takeover tab's group and brings the tab (and its window) forward for the owner. */
  async revealForTakeover(tabId: number): Promise<void> {
    const tab = await this.#chrome.tabs.get(tabId).catch(() => undefined);
    if (!tab) return;
    const windowId = tab.windowId;
    const groupId = tab.groupId;
    if (typeof groupId === "number" && groupId >= 0 && (await this.isReiGroup(groupId, windowId))) {
      await this.#chrome.tabGroups.update(groupId, { collapsed: false }).catch(() => undefined);
      await this.#muteGroup(groupId, windowId, false);
    }
    await this.#chrome.tabs.update(tabId, { active: true }).catch(() => undefined);
    await this.#chrome.windows.update(windowId, { focused: true }).catch(() => undefined);
  }

  async #join(tabId: number, windowId: number): Promise<number> {
    const tabs: ChromeTab[] = await this.#chrome.tabs.query({ windowId }).catch(() => []);
    for (const [groupId, knownWindow] of this.#known) {
      if (knownWindow !== windowId) continue;
      const info = await this.#chrome.tabGroups.get(groupId).catch(() => undefined);
      if (info?.title === GROUP_TITLE) {
        await this.#chrome.tabs.group({ tabIds: tabId, groupId });
        return groupId;
      }
      if (!info) this.#known.delete(groupId);
    }
    for (const tab of tabs) {
      if (typeof tab.groupId !== "number" || tab.groupId < 0) continue;
      if (await this.isReiGroup(tab.groupId, windowId)) {
        const groupId = tab.groupId;
        await this.#chrome.tabs.group({ tabIds: tabId, groupId });
        return groupId;
      }
    }
    const groupId = await this.#chrome.tabs.group({ tabIds: tabId, createProperties: { windowId } });
    this.#known.set(groupId, windowId);
    await this.#chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: GROUP_COLOR }).catch(() => undefined);
    return groupId;
  }

  async #muteGroup(groupId: number, windowId: number, muted: boolean): Promise<void> {
    const tabs = await this.#chrome.tabs.query({ windowId }).catch(() => []);
    for (const tab of tabs) {
      if (tab.groupId !== groupId || tab.id === undefined) continue;
      const current = tab.mutedInfo?.muted ?? tab.muted ?? false;
      if (current === muted) continue;
      await this.#chrome.tabs.update(tab.id, { muted }).catch(() => undefined);
    }
  }
}
