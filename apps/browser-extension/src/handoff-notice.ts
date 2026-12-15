// The in-Chrome handoff: on takeover start a Chrome notification names the agent and host, and alerts the owner
// to click Continue in the Rei toolbar button or in Rei when done.
import type { ChromeApi } from "./chrome-api.ts";

export const TAKEOVER_NOTIFICATION_PREFIX = "rei-takeover-";

export interface HandoffInfo {
  agent?: string;
  reason?: string | null;
  url?: string;
}

/** The tab id encoded in a takeover notification id, if it is one of ours. */
export function takeoverTabId(notificationId: string): number | undefined {
  if (!notificationId.startsWith(TAKEOVER_NOTIFICATION_PREFIX)) return undefined;
  const id = Number(notificationId.slice(TAKEOVER_NOTIFICATION_PREFIX.length));
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

function hostOf(url: string | undefined): string {
  if (!url) return "";
  try {
    const host = new URL(url).hostname;
    return host.replace(/^www\./, "");
  } catch {
    return "";
  }
}

export class HandoffNotices {
  readonly #chrome: ChromeApi;

  constructor(chrome: ChromeApi) {
    this.#chrome = chrome;
  }

  #iconUrl(): string {
    return this.#chrome.runtime?.getURL?.("icon.png") ?? "icon.png";
  }

  #presentation(info: HandoffInfo): { title: string; reason: string } {
    const host = hostOf(info.url) || "this page";
    const reason = info.reason?.trim();
    if (!reason) {
      return {
        title: `You are in control on ${host}`,
        reason: "Click Continue in the Rei toolbar button or in Rei when you are done.",
      };
    }
    const agent = info.agent?.trim() || "Rei";
    return {
      title: `${agent} needs you on ${host}`,
      reason,
    };
  }

  /** Shows the takeover notification for one tab. */
  async show(tabId: number, info: HandoffInfo = {}): Promise<void> {
    const { title, reason } = this.#presentation(info);
    await Promise.resolve(
      this.#chrome.notifications.create(`${TAKEOVER_NOTIFICATION_PREFIX}${tabId}`, {
        type: "basic",
        iconUrl: this.#iconUrl(),
        title,
        message: reason,
        priority: 2,
        requireInteraction: true,
      }),
    ).catch(() => undefined);
  }

  /** Clears the takeover notification for the tab. */
  async hide(tabId: number): Promise<void> {
    await Promise.resolve(this.#chrome.notifications.clear(`${TAKEOVER_NOTIFICATION_PREFIX}${tabId}`)).catch(
      () => undefined,
    );
  }
}
