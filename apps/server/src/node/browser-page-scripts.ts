// Shared page scripts and pure CDP-driver helpers used by both the container driver (browser-cdp.ts, over
// playwright-core) and the direct-CDP device driver (direct-cdp-driver.ts, without playwright-core).
import type { ScreenshotLabel, Viewport } from "../browser/driver.ts";
import { ACTIONABLE } from "../browser/snapshot-view.ts";

export const ACTION_MS = 10_000;
export const NAV_MS = 20_000;
export const NAV_START_MS = 500;
export const SETTLE_LOAD_MS = 3_000;
export const BACKOFF_MS = [300, 1_000, 2_000, 4_000, 8_000];
export const DOCUMENT_SETTLE_MS = 1_000;
export const DOM_QUIET_MS = 120;
export const NET_QUIET_EVENT = "net.quiet";
export const DOWNLOAD_ACTION_MS = 15_000;
export const DOWNLOAD_ARM_MS = 60_000;
export const DEFAULT_DOWNLOAD_LIMIT = 100 * 1024 * 1024;
/** What an address that answers with a download tells the agent. The file's name is the page's words, so it is left out. */
export const DOWNLOAD_STARTED =
  "That address started a download; it was saved to the Library. Use browser_wait with download=true to get it.";

/** Resolves after `quietMs` without DOM mutations, or at `maxMs`; runs in the page. */
export const DOM_QUIET = `({ quietMs, maxMs }) => new Promise((resolve) => {
  let finished = false;
  let quietTimer;
  const finish = () => {
    if (finished) return;
    finished = true;
    if (quietTimer !== undefined) clearTimeout(quietTimer);
    clearTimeout(hardTimer);
    observer.disconnect();
    resolve();
  };
  const arm = () => {
    if (finished) return;
    if (quietTimer !== undefined) clearTimeout(quietTimer);
    quietTimer = setTimeout(finish, quietMs);
  };
  const observer = new MutationObserver(arm);
  const hardTimer = setTimeout(finish, maxMs);
  try {
    const root = document.documentElement || document;
    observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
  } catch {
    finish();
    return;
  }
  arm();
})`;

/** True when a paused Document request belongs to an embedded iframe rather than the tab's main frame (fail-closed if unknown). */
export const isSubframeRequest = (frameId: string | undefined, mainFrameId: string | undefined): boolean =>
  Boolean(frameId && mainFrameId && frameId !== mainFrameId);

/** What is known about an element, run in the page (a string: the page's world has no DOM types here). */
export const DESCRIBE = `(el) => {
  if (!el || el.nodeType !== 1) return null;
  const tag = el.tagName.toLowerCase();
  const clip = (s) => String(s || "").replace(/\\s+/g, " ").trim().slice(0, 120);
  const attr = (n) => el.getAttribute(n);
  const link = el.closest ? el.closest("a[href]") : null;
  const inputType = tag === "input" ? (attr("type") || "text").toLowerCase() : null;
  const buttonLike = ["button", "submit", "reset", "image"];
  const nonText = ["button", "submit", "reset", "image", "checkbox", "radio", "range", "color", "file", "hidden"];
  const implicit = () => {
    if (link && tag !== "input" && tag !== "button") return "link";
    if (tag === "button") return "button";
    if (tag === "select") return el.multiple ? "listbox" : "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      if (buttonLike.includes(inputType)) return "button";
      if (inputType === "checkbox") return "checkbox";
      if (inputType === "radio") return "radio";
      if (inputType === "range") return "slider";
      if (inputType === "search") return "searchbox";
      return "textbox";
    }
    if (/^h[1-6]$/.test(tag)) return "heading";
    if (tag === "img") return "img";
    return tag;
  };
  const labelled = () => {
    const ids = attr("aria-labelledby");
    if (!ids) return "";
    return ids.split(/\\s+/).map((id) => { const n = el.ownerDocument.getElementById(id); return n ? n.textContent : ""; }).join(" ");
  };
  const labels = el.labels && el.labels.length ? Array.from(el.labels).map((l) => l.textContent).join(" ") : "";
  const own = buttonLike.includes(inputType) ? el.value : "";
  // What was typed in a rich-text or code editor is not a name for it, nor for a box around the editor.
  const typed = !!el.isContentEditable || !!(el.closest && el.closest('[role="textbox"], [role="code"]')) ||
    !!(el.querySelector && el.querySelector('[contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="code"]'));
  const text = tag === "input" || tag === "select" || tag === "textarea" || typed ? "" : el.textContent || (link ? link.textContent : "");
  const name = clip(attr("aria-label") || labelled() || labels || attr("alt") || own || attr("placeholder") || attr("title") || text);
  const editable = tag === "textarea" || (tag === "input" && !nonText.includes(inputType)) || !!el.isContentEditable;
  const ac = attr("autocomplete");
  return { role: attr("role") || implicit(), name, type: inputType, autocomplete: ac ? ac.toLowerCase() : null, editable };
}`;

/** Text as a wait compares it: case and runs of white space do not count. */
const waitText = (text: string): string => text.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * Whether a frame shows `text`, run in the page by both drivers so that a wait answers the same in each: page text plus
 * accessible names, button values and open shadow content, which is what a snapshot can show. Case and runs of white
 * space do not count, and nothing in a hidden frame does.
 */
export function textPresentExpression(text: string): string {
  return `(() => {
    const __reiNeedle = ${JSON.stringify(waitText(text))};
    const has = (value) => typeof value === "string" && value.replace(/\\s+/g, " ").toLowerCase().includes(__reiNeedle);
    const visible = (el) => {
      if (!el || el.nodeType !== 1) return false;
      if (el.closest("[hidden], [aria-hidden='true']")) return false;
      const style = el.ownerDocument.defaultView.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    /** What shows of a shadow root: innerText as the page lays it out, without styles, scripts and hidden parts. */
    const shadowText = (root) => {
      let out = "";
      for (const node of root.childNodes) {
        if (node.nodeType === 3) out += node.data;
        if (node.nodeType !== 1 || /^(style|script|template|noscript)$/i.test(node.tagName)) continue;
        const style = getComputedStyle(node);
        if (style.display === "none") continue;
        const text = typeof node.innerText === "string" ? node.innerText : node.textContent || "";
        out += /^(inline|contents)/.test(style.display) ? text : "\\n" + text + "\\n";
      }
      return out;
    };
    const visit = (root) => {
      const scan = root.nodeType === 9 ? root.body : root;
      if (!scan) return false;
      if (has(root.nodeType === 9 ? scan.innerText : shadowText(root))) return true;
      const walker = document.createTreeWalker(scan, NodeFilter.SHOW_ELEMENT);
      for (let el = walker.nextNode(); el; el = walker.nextNode()) {
        if (el.shadowRoot && visible(el) && visit(el.shadowRoot)) return true;
        const button = el.tagName === "INPUT" && /^(button|submit|reset)$/i.test(el.type);
        const labelledBy = el.getAttribute("aria-labelledby");
        if (
          !button &&
          !labelledBy &&
          !el.hasAttribute("aria-label") &&
          !el.hasAttribute("title") &&
          !el.hasAttribute("alt") &&
          !el.hasAttribute("placeholder")
        )
          continue;
        if (!visible(el)) continue;
        if (
          (button && has(el.value)) ||
          has(el.getAttribute("aria-label")) ||
          has(el.getAttribute("title")) ||
          has(el.getAttribute("alt")) ||
          has(el.getAttribute("placeholder"))
        )
          return true;
        if (labelledBy)
          for (const id of labelledBy.split(/\\s+/)) {
            const ref = typeof root.getElementById === "function" ? root.getElementById(id) : null;
            if (ref && (has(ref.innerText) || has(ref.textContent))) return true;
          }
      }
      return false;
    };
    // A frame that is not laid out shows nothing; a frame of this site can also be asked about its own iframe.
    if (document.documentElement && document.documentElement.getClientRects().length === 0) return false;
    let host = null;
    try { host = window.frameElement; } catch {}
    if (host && !visible(host)) return false;
    return visit(document);
  })()`;
}

/** Whether an address is the one a wait names: it contains the text, or matches it whole when it has a `*` (anything). */
export function urlMatcher(value: string): (url: string) => boolean {
  if (!value.includes("*")) return (url) => url.includes(value);
  const pattern = new RegExp(
    `^${value
      .split(/\*+/)
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")}$`,
    "s",
  );
  return (url) => pattern.test(url);
}

/** Captures an authenticated page resource (http/https/blob:/data:) as base64 for direct Library save. */
export const CAPTURE_DOWNLOAD = `async (arg) => {
  let absolute;
  try { absolute = new URL(String(arg.url), location.href).href; }
  catch { return { ok: false, error: "That is not a valid URL." }; }
  let targetUrl;
  try { targetUrl = new URL(absolute); }
  catch { return { ok: false, error: "That is not a valid URL." }; }
  if (!["http:", "https:", "blob:", "data:"].includes(targetUrl.protocol))
    return { ok: false, error: "Only http(s), blob: or data: URLs can be downloaded." };
  let response;
  try { response = await fetch(absolute, { credentials: "include" }); }
  catch (error) {
    return { ok: false, error: "The page could not fetch that address: " + String((error && error.message) || error) };
  }
  if (!response.ok && response.type !== "opaque")
    return { ok: false, error: "The page could not fetch that address (HTTP " + response.status + ")." };
  const blob = await response.blob();
  if (blob.size > arg.maxBytes) return { ok: false, error: "That file is larger than the download limit." };
  let filename = "";
  const disposition = response.headers.get("content-disposition") || "";
  const star = /filename\\*=UTF-8''([^;]+)/i.exec(disposition);
  if (star) { try { filename = decodeURIComponent(star[1].trim().replace(/^"|"$/g, "")); } catch {} }
  if (!filename) {
    const plain = /filename="?([^";]+)"?/i.exec(disposition);
    if (plain) filename = plain[1].trim();
  }
  if (!filename) {
    try {
      const path = new URL(absolute);
      if (path.protocol === "http:" || path.protocol === "https:") {
        const part = path.pathname.split("/").filter(Boolean).pop() || "";
        if (part) filename = decodeURIComponent(part);
      }
    } catch {}
  }
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk)
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return { ok: true, name: filename || "download", mediaType: blob.type || "", base64: btoa(binary) };
}`;

/** The focused <select>, if any: its options as the picker shows them. */
export const SELECT_STATE = `(() => {
  const el = document.activeElement;
  if (!el || el.tagName !== "SELECT") return null;
  return { multiple: !!el.multiple, options: Array.from(el.options).map((o) => ({ label: (o.label || o.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 200), value: o.value, selected: o.selected })) };
})()`;

export const SET_SELECT = `(values) => {
  const el = document.activeElement;
  if (!el || el.tagName !== "SELECT") return false;
  const want = new Set(values);
  let any = false;
  for (const o of Array.from(el.options)) { const on = want.has(o.value); if (!el.multiple && any) { o.selected = false; continue; } o.selected = on; if (on) any = true; }
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
}`;

/** Most labels one annotated screenshot carries: more would hide the page under tags. */
export const MAX_LABELS = 150;

/** One node of `ariaSnapshotJSON({ mode: "ai", boxes: true })`: what the labels need of it. */
export interface AriaNode {
  role?: string;
  name?: string;
  ref?: string;
  cursor?: string;
  box?: { x: number; y: number; width: number; height: number };
  children?: unknown;
}

/** The elements in the viewport that can be acted on, in page order: a ref, a box that shows, and an actionable role or a pointer cursor. */
export function labelsOf(
  tree: unknown,
  viewport: Viewport,
  max = MAX_LABELS,
): { label: ScreenshotLabel; box: NonNullable<AriaNode["box"]> }[] {
  const out: { label: ScreenshotLabel; box: NonNullable<AriaNode["box"]> }[] = [];
  const walk = (node: unknown): void => {
    if (out.length >= max || !node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    const n = node as AriaNode;
    const b = n.box;
    const shows =
      b &&
      b.width > 0 &&
      b.height > 0 &&
      b.x < viewport.width &&
      b.y < viewport.height &&
      b.x + b.width > 0 &&
      b.y + b.height > 0;
    if (n.ref && shows && ((n.role !== undefined && ACTIONABLE.has(n.role)) || n.cursor === "pointer"))
      out.push({ label: { ref: n.ref, role: n.role ?? "", name: n.name ?? "" }, box: b });
    walk(n.children);
  };
  walk(tree);
  return out;
}

/**
 * Draws the labels in the page, run in the page (a string, like DESCRIBE). The host is a fixed, click-through layer over
 * the whole viewport with a closed shadow root: the user's live view may show the labels for a moment, and page scripts
 * cannot easily read or poke them. It is found again by a one-off attribute, so the page has no fixed name to look for.
 */
export const OVERLAY = `(arg) => {
  const host = document.createElement("div");
  host.setAttribute(arg.attr, "");
  host.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647;margin:0;padding:0;border:0;background:none";
  const root = host.attachShadow({ mode: "closed" });
  const w = window.innerWidth, h = window.innerHeight;
  for (const item of arg.items) {
    const box = document.createElement("div");
    box.style.cssText = "position:absolute;box-sizing:border-box;outline:2px solid #e11d48;outline-offset:-1px;left:" + item.x + "px;top:" + item.y + "px;width:" + item.width + "px;height:" + item.height + "px";
    const tag = document.createElement("div");
    tag.textContent = item.ref;
    tag.style.cssText = "position:absolute;left:0;top:0;padding:0 3px;font:bold 11px/14px monospace;color:#fff;background:#e11d48;white-space:nowrap";
    box.appendChild(tag);
    root.appendChild(box);
  }
  document.documentElement.appendChild(host);
  // A tag sits just above its element's corner so it hides none of it; it moves inside where there is no room above.
  // Keep every tag inside the viewport (an element that starts above or left of it has its corner out of sight).
  const kids = root.children;
  for (let i = 0; i < kids.length; i++) {
    const it = arg.items[i], tag = kids[i].firstChild;
    const tw = tag.offsetWidth, th = tag.offsetHeight;
    tag.style.left = Math.max(0, Math.min(w - tw, it.x)) - it.x + "px";
    tag.style.top = Math.max(0, Math.min(h - th, it.y - th >= 0 ? it.y - th : it.y)) - it.y + "px";
  }
}`;
export const UNOVERLAY = `(attr) => { document.querySelectorAll("[" + attr + "]").forEach((n) => n.remove()); }`;

export const first = (e: unknown): string =>
  (e instanceof Error ? e.message : String(e))
    .split("\n")[0]!
    .replace(/^[A-Za-z]+\.[A-Za-z]+: /, "")
    .trim()
    .slice(0, 240);
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Playwright logs a short node preview, possibly followed by a preview of its containing subtree. */
export function coveringElement(preview: string): string {
  const node = /^<([\w:-]+)\b((?:"[^"]*"|[^">])*)>([^<]*)/.exec(preview);
  if (!node) return "<element>";
  const [, tag, attrs = "", content = ""] = node;
  const id = /(?:^|\s)id="([^"]*)"/.exec(attrs)?.[1]?.trim().slice(0, 80);
  const classes = /(?:^|\s)class="([^"]*)"/.exec(attrs)?.[1]?.trim().split(/\s+/).filter(Boolean).slice(0, 2) ?? [];
  const label = content.replace(/\s+/g, " ").trim().slice(0, 60);
  return `<${tag}${id ? `#${id}` : ""}${classes.map((c) => `.${c.slice(0, 48)}`).join("")}${label ? ` "${label}"` : ""}>`;
}

/** An answer that leaves the browser on the page it was on. */
export const isNoContent = (status: number | undefined): boolean => status === 204 || status === 205;

/** Whether a Fetch.requestPaused event is for the Response stage (including network errors at that stage). */
export function isFetchResponsePause(event: {
  responseStatusCode?: number;
  responseHeaders?: unknown[];
  responseErrorReason?: string;
}): boolean {
  return (
    event.responseStatusCode !== undefined ||
    event.responseHeaders !== undefined ||
    event.responseErrorReason !== undefined
  );
}

/** Whether a container download is close enough to an agent action / explicit browser_download to be allowed. */
export function isAgentDownload(lastActionAt: number, armedAt: number | undefined, now: number): boolean {
  return now - lastActionAt < DOWNLOAD_ACTION_MS || (armedAt !== undefined && now - armedAt < DOWNLOAD_ARM_MS);
}

/** Fetch.enable patterns for a window: Request stage for the navigation guard, Response stage on device tabs in auto. */
export function fetchInterceptPatterns(options: {
  guard: boolean;
  device: boolean;
  dialogMode: "auto" | "ask";
}): { resourceType: "Document"; requestStage: "Request" | "Response" }[] {
  const patterns: { resourceType: "Document"; requestStage: "Request" | "Response" }[] = [];
  if (options.guard) patterns.push({ resourceType: "Document", requestStage: "Request" });
  if (options.device && options.dialogMode === "auto")
    patterns.push({ resourceType: "Document", requestStage: "Response" });
  return patterns;
}
