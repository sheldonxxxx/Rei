// The notice when the owner clicks Cancel on Chrome's "Rei is debugging this browser" bar: a burst of cancel detaches
// within a five-second window becomes one clear Chrome notification saying how to lend the tab again.
import type { ChromeApi } from "./chrome-api.ts";

export const DETACH_COALESCE_MS = 5_000;
export const DETACH_NOTIFICATION_ID = "rei-debug-detached";

export class DetachNotifier {
  readonly #chrome: ChromeApi;
  readonly #now: () => number;
  #quietUntil = 0;

  constructor(chrome: ChromeApi, now: () => number = Date.now) {
    this.#chrome = chrome;
    this.#now = now;
  }

  /** Records a canceled_by_user detach; returns true when it produced the window's one notification. */
  record(host?: string): boolean {
    const now = this.#now();
    if (now < this.#quietUntil) {
      // Rolling window: a burst of detaches keeps coalescing until 5 s of quiet.
      this.#quietUntil = now + DETACH_COALESCE_MS;
      return false;
    }
    this.#quietUntil = now + DETACH_COALESCE_MS;
    const where = host ? ` the tab on ${host}` : " a tab";
    const message =
      `Chrome stopped Rei's debugging of${where}. To let Rei back in, click the Rei extension in the toolbar ` +
      `and choose "Lend this tab to Rei".`;
    const iconUrl = this.#chrome.runtime?.getURL?.("icon.png") ?? "icon.png";
    void Promise.resolve(
      this.#chrome.notifications.create(DETACH_NOTIFICATION_ID, {
        type: "basic",
        iconUrl,
        title: "Rei lost access to a tab",
        message,
      }),
    ).catch(() => undefined);
    return true;
  }
}
