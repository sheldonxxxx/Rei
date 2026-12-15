// The in-Chrome handoff: on takeover start a Chrome notification names the agent and host, and an isolated Shadow DOM
// card in the top-right corner shows the reason with a Continue button that completes the takeover for the owner.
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

/** Self-contained page function: draws the card in an open Shadow DOM, isolated from the host page's CSS. */
export function renderTakeoverCard(data: { tabId: number; title: string; reason: string }): void {
  const doc = document;
  for (const old of Array.from(doc.querySelectorAll(`[${"data-rei-takeover-card"}]`))) old.remove();
  if (!doc.documentElement) return;
  const host = doc.createElement("div");
  host.setAttribute("data-rei-takeover-card", "");
  for (const [name, value] of [
    ["all", "initial"],
    ["position", "fixed"],
    ["top", "16px"],
    ["right", "16px"],
    ["left", "auto"],
    ["bottom", "auto"],
    ["z-index", "2147483647"],
    ["display", "block"],
    ["margin", "0"],
    ["padding", "0"],
    ["width", "auto"],
  ] as const) {
    host.style.setProperty(name, value, "important");
  }
  const root = host.attachShadow({ mode: "open" });
  const style = doc.createElement("style");
  style.textContent = `
    :host { all: initial; }
    .card {
      box-sizing: border-box;
      width: 332px;
      max-width: calc(100vw - 32px);
      display: flex;
      flex-direction: column;
      gap: 10px;
      padding: 16px;
      border-radius: 12px;
      background: #111827;
      color: #f9fafb;
      border: 1px solid rgba(255, 255, 255, 0.14);
      box-shadow: 0 14px 36px rgba(0, 0, 0, 0.32);
      font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      text-align: left;
      letter-spacing: normal;
    }
    .eyebrow { font-size: 11px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: #93c5fd; }
    .title { font-size: 15px; font-weight: 650; line-height: 1.3; margin: 0; }
    .reason { margin: 0; color: #e5e7eb; overflow-wrap: anywhere; }
    .row { display: flex; justify-content: flex-end; margin-top: 2px; }
    button {
      appearance: none;
      border: 0;
      border-radius: 8px;
      padding: 8px 14px;
      background: #3b82f6;
      color: #ffffff;
      font: inherit;
      font-weight: 650;
      cursor: pointer;
    }
    button:hover { background: #2563eb; }
    button:disabled { opacity: 0.7; cursor: default; }
  `;
  const card = doc.createElement("div");
  card.className = "card";
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-live", "polite");
  const eyebrow = doc.createElement("div");
  eyebrow.className = "eyebrow";
  eyebrow.textContent = "Rei";
  const title = doc.createElement("p");
  title.className = "title";
  title.textContent = data.title;
  const reason = doc.createElement("p");
  reason.className = "reason";
  reason.textContent = data.reason;
  const row = doc.createElement("div");
  row.className = "row";
  const button = doc.createElement("button");
  button.type = "button";
  button.textContent = "Continue";
  button.addEventListener("click", () => {
    if (button.disabled) return;
    button.disabled = true;
    button.textContent = "Continuing…";
    const api = (globalThis as { chrome?: { runtime?: { sendMessage?: (message: unknown) => unknown } } }).chrome;
    const reset = () => {
      button.disabled = false;
      button.textContent = "Continue";
    };
    try {
      const sent = api?.runtime?.sendMessage?.({ type: "takeover-continue", tabId: data.tabId });
      if (sent && typeof (sent as { then?: unknown }).then === "function") {
        (sent as Promise<{ ok?: boolean }>).then((response) => {
          if (response?.ok !== true) reset();
        }, reset);
      } else if (!sent || (sent as { ok?: boolean }).ok !== true) {
        reset();
      }
    } catch {
      reset();
    }
  });
  row.append(button);
  card.append(eyebrow, title, reason, row);
  root.append(style, card);
  doc.documentElement.append(host);
}

/** Self-contained page function: removes Rei's takeover card from the page. */
export function removeTakeoverCard(): void {
  for (const old of Array.from(document.querySelectorAll(`[${"data-rei-takeover-card"}]`))) old.remove();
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
    const agent = info.agent?.trim() || "Rei";
    const host = hostOf(info.url);
    return {
      title: `${agent} needs you on ${host || "this page"}`,
      reason: info.reason?.trim() || "Take over in Chrome to continue.",
    };
  }

  /** Shows the takeover notification and floating card for one tab. */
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
    await this.showCard(tabId, info);
  }

  /** Injects the floating card without firing another OS notification (on navigation or worker restore). */
  async showCard(tabId: number, info: HandoffInfo = {}): Promise<void> {
    const { title, reason } = this.#presentation(info);
    await Promise.resolve(
      this.#chrome.scripting.executeScript({
        target: { tabId },
        world: "ISOLATED",
        func: renderTakeoverCard,
        args: [{ tabId, title, reason }],
      }),
    ).catch(() => undefined);
  }

  /** Clears the takeover notification and removes the card from the tab. */
  async hide(tabId: number): Promise<void> {
    await Promise.resolve(this.#chrome.notifications.clear(`${TAKEOVER_NOTIFICATION_PREFIX}${tabId}`)).catch(
      () => undefined,
    );
    await Promise.resolve(
      this.#chrome.scripting.executeScript({
        target: { tabId },
        world: "ISOLATED",
        func: removeTakeoverCard,
      }),
    ).catch(() => undefined);
  }
}
