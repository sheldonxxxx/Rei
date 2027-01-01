// Pre-DownloadManager download interception for browser pages (ticket 08). `installDownloadIntercept` runs in the page
// (serialized by Playwright, like the file pickers): it delivers showSaveFilePicker output, `<a download>` and
// blob:/data: link bytes through a chunked CDP binding into CdpBrowserDriver, and records a short-lived CORS fallback
// hint for Fetch Response-stage interception. Inactive during human takeover (`__reiSaveFilePickerActive === false`).
// The server-side helpers and PageDownloadReceiver below run in Node and are unit-testable on their own.

export const DOWNLOAD_CHUNK_BYTES = 512 * 1024;
export const DOWNLOAD_HINT_TTL_MS = 15_000;
export const DOWNLOAD_BINDING_PREFIX = "__reiDownloadBinding_";

export interface DownloadInterceptConfig {
  binding: string;
  nonce: string;
  maxBytes: number;
}

export interface DownloadHint {
  url: string;
  name: string;
  at: number;
}

interface DownloadInterceptWindow extends Window {
  __reiSaveFilePickerActive?: boolean;
  __reiDownloadConfig?: DownloadInterceptConfig;
  __reiDownloadInterceptInstalled?: boolean;
  __reiDeliverDownload?: (source: Blob, meta: { name: string; mediaType?: string; url?: string }) => Promise<boolean>;
}

// Serialized by Playwright and installed before site scripts can cache HTMLAnchorElement.prototype.click.
export function installDownloadIntercept(): void {
  const page = window as unknown as DownloadInterceptWindow & Record<string, unknown>;
  if (page.__reiDownloadInterceptInstalled) return;
  Object.defineProperty(page, "__reiDownloadInterceptInstalled", { value: true, configurable: true });

  type Config = DownloadInterceptConfig & { send: (payload: object) => void };
  const config = (): Config | undefined => {
    const current = page.__reiDownloadConfig;
    if (
      !current ||
      typeof current.binding !== "string" ||
      typeof current.nonce !== "string" ||
      typeof current.maxBytes !== "number"
    )
      return undefined;
    const binding = page[current.binding];
    if (typeof binding !== "function") return undefined;
    return {
      ...current,
      send: (payload: object) => {
        try {
          (binding as (text: string) => void)(JSON.stringify({ ...payload, nonce: current.nonce }));
        } catch {
          // The target navigated or the binding was removed.
        }
      },
    };
  };
  const active = (): boolean => page.__reiSaveFilePickerActive !== false;
  const noControls = (text: string): string => {
    let out = "";
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      out += code < 0x20 || code === 0x7f ? "_" : text[i]!;
    }
    return out;
  };
  const clean = (raw: unknown, fallback = "download"): string => {
    const value =
      noControls(String(raw ?? ""))
        .split(/[\\/]/)
        .pop()
        ?.trim() ?? "";
    return (value === "" || value === "." || value === ".." ? fallback : value).slice(0, 240);
  };
  const dispositionName = (value: string): string => {
    const star = /filename\*=UTF-8''([^;]+)/i.exec(value);
    if (star?.[1]) {
      try {
        return clean(decodeURIComponent(star[1].trim().replace(/^"|"$/g, "")));
      } catch {
        // fall through to the plain parameter
      }
    }
    const plain = /filename="?([^";]+)"?/i.exec(value);
    return plain?.[1] ? clean(plain[1].trim()) : "";
  };
  const urlName = (raw: string): string => {
    try {
      const url = new URL(raw);
      if (url.protocol === "blob:" || url.protocol === "data:") return "";
      const part = url.pathname.split("/").filter(Boolean).pop() ?? "";
      return part ? clean(decodeURIComponent(part)) : "";
    } catch {
      return "";
    }
  };
  const base64 = (bytes: Uint8Array): string => {
    let binary = "";
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step)
      binary += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + step)));
    return btoa(binary);
  };
  const newId = (): string =>
    typeof crypto?.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

  const deliverStream = async (
    cfg: Config,
    stream: ReadableStream<Uint8Array> | null,
    meta: { name: string; mediaType?: string; url?: string },
    knownSize?: number,
  ): Promise<void> => {
    const id = newId();
    const limit = Math.max(0, cfg.maxBytes);
    const name = clean(meta.name);
    const mediaType = String(meta.mediaType ?? "");
    const url = String(meta.url ?? "");
    const size =
      typeof knownSize === "number" && Number.isFinite(knownSize) && knownSize >= 0 ? Math.floor(knownSize) : 0;
    cfg.send({ type: "start", id, name, mediaType, url, size });
    if (size > limit) {
      cfg.send({ type: "abort", id, reason: "limit" });
      return;
    }
    if (!stream) {
      cfg.send({ type: "end", id });
      return;
    }
    const reader = stream.getReader();
    const buffer = new Uint8Array(512 * 1024);
    let fill = 0;
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.length === 0) continue;
        total += value.length;
        if (total > limit) {
          await reader.cancel().catch(() => undefined);
          cfg.send({ type: "abort", id, reason: "limit" });
          return;
        }
        let offset = 0;
        while (offset < value.length) {
          const take = Math.min(buffer.length - fill, value.length - offset);
          buffer.set(value.subarray(offset, offset + take), fill);
          fill += take;
          offset += take;
          if (fill === buffer.length) {
            cfg.send({ type: "chunk", id, data: base64(buffer) });
            fill = 0;
          }
        }
      }
      if (fill > 0) cfg.send({ type: "chunk", id, data: base64(buffer.subarray(0, fill)) });
      cfg.send({ type: "end", id });
    } catch (error) {
      await reader.cancel().catch(() => undefined);
      const reason = error instanceof Error ? error.message : String(error ?? "");
      cfg.send({ type: "abort", id, reason: reason || "download failed" });
    }
  };

  page.__reiDeliverDownload = async (source, meta) => {
    const cfg = config();
    if (!cfg) return false;
    try {
      let stream: ReadableStream<Uint8Array> | null = typeof source.stream === "function" ? source.stream() : null;
      if (!stream) {
        const bytes = new Uint8Array(await source.arrayBuffer());
        stream = {
          getReader() {
            let done = false;
            return {
              read: async () => {
                if (done) return { done: true as const, value: undefined };
                done = true;
                return { done: false as const, value: bytes };
              },
              cancel: async () => undefined,
            };
          },
        } as unknown as ReadableStream<Uint8Array>;
      }
      await deliverStream(
        cfg,
        stream,
        {
          name: meta.name,
          ...(meta.mediaType !== undefined ? { mediaType: meta.mediaType } : {}),
          ...(meta.url !== undefined ? { url: meta.url } : {}),
        },
        source.size,
      );
    } catch (error) {
      const id = newId();
      cfg.send({
        type: "start",
        id,
        name: clean(meta.name),
        mediaType: meta.mediaType ?? "",
        url: meta.url ?? "",
        size: 0,
      });
      cfg.send({ type: "abort", id, reason: error instanceof Error ? error.message : String(error ?? "") });
    }
    return true;
  };

  const restricted = /^(?:file|chrome|chrome-extension|chrome-untrusted|devtools|view-source|javascript):/i;
  const bypass = new WeakSet<HTMLAnchorElement>();
  const inFlight = new WeakSet<HTMLAnchorElement>();
  const anchorFor = (event: Event): HTMLAnchorElement | undefined => {
    for (const node of event.composedPath?.() ?? []) if (node instanceof HTMLAnchorElement) return node;
    const target = event.target;
    if (target instanceof Element) return target.closest("a") ?? undefined;
    return target instanceof Node ? (target.parentElement?.closest("a") ?? undefined) : undefined;
  };
  const qualifies = (anchor: HTMLAnchorElement): boolean =>
    anchor.hasAttribute("download") || /^(?:blob|data):/i.test(anchor.href || "");
  const anchorName = (anchor: HTMLAnchorElement): string => {
    const raw = anchor.getAttribute("download") ?? "";
    return raw.trim() === "" ? "" : clean(raw);
  };

  const nativeClick = HTMLAnchorElement.prototype.click;
  const nativeFallback = (anchor: HTMLAnchorElement): void => {
    bypass.add(anchor);
    const target = anchor.getAttribute("target");
    if (target && target.toLowerCase() !== "_self") anchor.removeAttribute("target");
    try {
      nativeClick.call(anchor);
    } finally {
      bypass.delete(anchor);
      if (target !== null) anchor.setAttribute("target", target);
    }
  };

  const intercept = (anchor: HTMLAnchorElement, event?: Event): boolean => {
    if (bypass.has(anchor) || !active() || !qualifies(anchor)) return false;
    const href = anchor.href;
    let resolved: URL | undefined;
    try {
      resolved = new URL(href, location.href);
    } catch {
      return false;
    }
    if (restricted.test(resolved.protocol)) {
      event?.preventDefault();
      return true;
    }
    if (inFlight.has(anchor)) {
      event?.preventDefault();
      return true;
    }
    const cfg = config();
    if (!cfg) return false;
    event?.preventDefault();
    inFlight.add(anchor);
    void (async () => {
      try {
        const isCorsTypeError = (error: unknown): boolean =>
          error instanceof TypeError || /Failed to fetch|NetworkError|Load failed/i.test(String(error));
        const crossOrigin =
          (resolved.protocol === "http:" || resolved.protocol === "https:") && resolved.origin !== location.origin;
        let response: Response;
        try {
          response = await fetch(href, { credentials: "include" });
        } catch (error) {
          if (!crossOrigin || !isCorsTypeError(error)) {
            nativeFallback(anchor);
            return;
          }
          // Wildcard-CORS signed URLs reject credentialed fetches but allow a credential-less retry.
          try {
            response = await fetch(href, { credentials: "omit" });
          } catch {
            cfg.send({
              type: "hint",
              id: newId(),
              url: href,
              name: anchorName(anchor) || urlName(href),
              at: Date.now(),
            });
            nativeFallback(anchor);
            return;
          }
        }
        if (!response.ok && response.type !== "opaque") {
          const id = newId();
          const name = clean(
            anchorName(anchor) || dispositionName(response.headers.get("content-disposition") ?? "") || urlName(href),
          );
          cfg.send({
            type: "start",
            id,
            name,
            mediaType: response.headers.get("content-type") ?? "",
            url: href,
            size: 0,
          });
          cfg.send({ type: "abort", id, reason: `HTTP ${response.status}` });
          return;
        }
        const disposition = response.headers.get("content-disposition") ?? "";
        const contentType = response.headers.get("content-type") ?? "";
        const name = clean(anchorName(anchor) || dispositionName(disposition) || urlName(href));
        const lengthHeader = response.headers.get("content-length");
        const length = lengthHeader && /^\d+$/.test(lengthHeader.trim()) ? Number(lengthHeader.trim()) : undefined;
        await deliverStream(cfg, response.body, { name, mediaType: contentType, url: href }, length);
      } finally {
        inFlight.delete(anchor);
      }
    })();
    return true;
  };

  document.addEventListener(
    "click",
    (event) => {
      if (event.defaultPrevented || !active()) return;
      const anchor = anchorFor(event);
      if (!anchor || bypass.has(anchor)) return;
      intercept(anchor, event);
    },
    false,
  );

  HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement): void {
    if (bypass.has(this) || !active() || !qualifies(this)) {
      nativeClick.call(this);
      return;
    }
    if (this.isConnected) {
      // Let the browser dispatch the real click event so page listeners and defaultPrevented are respected; our
      // bubble-phase document listener intercepts it and prevents native download navigation.
      nativeClick.call(this);
      return;
    }
    // Detached anchors never reach the document listener: intercept them directly.
    intercept(this);
  };
}

/** Whether a Content-Disposition header is an attachment disposition: its type says so, whatever the file's name is. */
export function isAttachmentDisposition(value: string): boolean {
  return value.split(";", 1)[0]!.trim().toLowerCase() === "attachment";
}

/** Whether a Content-Type is a binary/downloadable type Chrome would otherwise hand to DownloadManager. */
export function isDownloadableContentType(value: string): boolean {
  const type = value.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!type.startsWith("application/")) return false;
  if (
    type === "application/octet-stream" ||
    type === "application/zip" ||
    type === "application/gzip" ||
    type === "application/msword" ||
    type === "application/rtf" ||
    type === "application/java-archive" ||
    type === "application/epub+zip"
  )
    return true;
  return type.startsWith("application/x-") || type.startsWith("application/vnd.");
}

function noControlCharacters(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    out += code < 0x20 || code === 0x7f ? "_" : text[i]!;
  }
  return out;
}

export function sanitizeDownloadName(raw: unknown, fallback = "download"): string {
  const value =
    noControlCharacters(String(raw ?? ""))
      .split(/[\\/]/)
      .pop()
      ?.trim() ?? "";
  return (value === "" || value === "." || value === ".." ? fallback : value).slice(0, 240);
}

export function filenameFromDisposition(value: string): string {
  const star = /filename\*=UTF-8''([^;]+)/i.exec(value);
  if (star?.[1]) {
    try {
      return sanitizeDownloadName(decodeURIComponent(star[1].trim().replace(/^"|"$/g, "")), "");
    } catch {
      // use the plain parameter
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(value);
  return plain?.[1] ? sanitizeDownloadName(plain[1].trim(), "") : "";
}

export function downloadNameFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "blob:" || parsed.protocol === "data:") return "";
    const part = parsed.pathname.split("/").filter(Boolean).pop() ?? "";
    return part ? sanitizeDownloadName(decodeURIComponent(part), "") : "";
  } catch {
    return "";
  }
}

export function downloadLimitError(limit: number): string {
  return `The file is larger than the ${Math.max(1, Math.round(limit / (1024 * 1024)))} MiB download limit.`;
}

/** Only a successful response with a body may be captured as a Library download. */
export function isDownloadableResponseStatus(status: number | undefined): boolean {
  return status === undefined || (status >= 200 && status < 300 && status !== 204 && status !== 205);
}

export type CapturedResponse =
  | { ok: true; bytes: Uint8Array<ArrayBuffer> }
  | { ok: false; limit: number; size: number }
  | { ok: false; failure: string; size: number }
  | { ok: false; fallback: true };

export interface ResponseBodyCdp {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

function joinChunks(chunks: Uint8Array[], total: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(total) as Uint8Array<ArrayBuffer>;
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

async function responseBodyFallback(cdp: ResponseBodyCdp, requestId: string, limit: number): Promise<CapturedResponse> {
  try {
    const body = (await cdp.send("Fetch.getResponseBody", { requestId })) as
      | { body?: string; base64Encoded?: boolean }
      | undefined;
    if (!body || typeof body.body !== "string") return { ok: false, fallback: true };
    const bytes = body.base64Encoded ? Buffer.from(body.body, "base64") : Buffer.from(body.body, "utf8");
    if (bytes.length > limit) return { ok: false, limit, size: bytes.length };
    return { ok: true, bytes: joinChunks([new Uint8Array(bytes)], bytes.length) };
  } catch {
    return { ok: false, fallback: true };
  }
}

/**
 * Reads a paused Fetch Response body. `Fetch.getResponseBody` / caller `continueResponse` fallback happens only when
 * taking the stream itself failed; once the stream is open, IO.read failures abort and report an interrupted failure.
 */
export async function readPausedResponse(
  cdp: ResponseBodyCdp,
  requestId: string,
  limit: number,
): Promise<CapturedResponse> {
  let stream: string | undefined;
  try {
    const opened = (await cdp.send("Fetch.takeResponseBodyAsStream", { requestId })) as { stream?: string } | undefined;
    stream = typeof opened?.stream === "string" && opened.stream !== "" ? opened.stream : undefined;
  } catch {
    stream = undefined;
  }
  if (!stream) return responseBodyFallback(cdp, requestId, limit);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const read = (await cdp.send("IO.read", { handle: stream, size: DOWNLOAD_CHUNK_BYTES })) as
        | { data?: string; base64Encoded?: boolean; eof?: boolean }
        | undefined;
      if (typeof read?.data === "string" && read.data.length > 0) {
        const bytes = read.base64Encoded ? Buffer.from(read.data, "base64") : Buffer.from(read.data, "utf8");
        total += bytes.length;
        if (total > limit) {
          await cdp.send("IO.close", { handle: stream }).catch(() => undefined);
          return { ok: false, limit, size: total };
        }
        chunks.push(new Uint8Array(bytes));
      }
      if (read?.eof) break;
      if (!read || typeof read.data !== "string") {
        await cdp.send("IO.close", { handle: stream }).catch(() => undefined);
        return { ok: false, failure: "The download could not be read.", size: total };
      }
    }
  } catch (error) {
    await cdp.send("IO.close", { handle: stream }).catch(() => undefined);
    const detail = error instanceof Error ? error.message : String(error ?? "read failed");
    return {
      ok: false,
      failure: `The download could not be read (${detail.split("\n")[0] ?? "read failed"}).`,
      size: total,
    };
  }
  await cdp.send("IO.close", { handle: stream }).catch(() => undefined);
  return { ok: true, bytes: joinChunks(chunks, total) };
}

export interface PageDownloadReceiverEvents {
  /** May a new page-delivered download start (dialog auto and the recent-action / armed gate)? */
  canStart(): boolean;
  /** May an in-progress transfer continue (dialog still auto and the window still alive)? */
  canContinue(): boolean;
  limit(): number;
  started(name: string, totalBytes: number): void;
  completed(download: { name: string; size: number; mediaType: string; file: Uint8Array<ArrayBuffer> }): void;
  failed(name: string, size: number, error: string): void;
  hinted(hint: DownloadHint): void;
}

interface ReceiverTransfer {
  id: string;
  name: string;
  mediaType: string;
  url: string;
  size: number;
  chunks: Uint8Array[];
}

export interface PageDownloadReceiverOptions {
  maxConcurrent?: number;
  maxBufferedBytes?: number;
  maxCompletedPerWindow?: number;
  maxCompletedBytesPerWindow?: number;
  windowMs?: number;
  now?: () => number;
}

const DEFAULT_MAX_CONCURRENT = 4;
const DEFAULT_MAX_COMPLETED_PER_WINDOW = 20;
const DEFAULT_WINDOW_MS = 60_000;

/** Server side of the page-to-driver chunked binding (start/chunk/end/abort) and CORS hint messages. */
export class PageDownloadReceiver {
  readonly #transfers = new Map<string, ReceiverTransfer>();
  readonly #events: PageDownloadReceiverEvents;
  readonly #options: PageDownloadReceiverOptions;
  readonly #completed: { at: number; bytes: number }[] = [];
  #bufferedBytes = 0;

  constructor(events: PageDownloadReceiverEvents, options: PageDownloadReceiverOptions = {}) {
    this.#events = events;
    this.#options = options;
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  #pruneWindow(now: number): void {
    const windowMs = this.#options.windowMs ?? DEFAULT_WINDOW_MS;
    while (this.#completed.length > 0 && now - this.#completed[0]!.at >= windowMs) {
      this.#completed.shift();
    }
  }

  #windowBytes(): number {
    let total = 0;
    for (const item of this.#completed) total += item.bytes;
    return total;
  }

  #deleteTransfer(id: string, transfer: ReceiverTransfer): void {
    this.#transfers.delete(id);
    this.#bufferedBytes = Math.max(0, this.#bufferedBytes - transfer.size);
  }

  get active(): number {
    return this.#transfers.size;
  }

  message(raw: string, expectedNonce: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const msg = parsed as Record<string, unknown>;
    if (msg.nonce !== expectedNonce) return;
    const id = typeof msg.id === "string" ? msg.id : "";
    switch (msg.type) {
      case "start": {
        if (!id || !this.#events.canStart() || this.#transfers.has(id)) return;
        const name = sanitizeDownloadName(msg.name);
        const declared =
          typeof msg.size === "number" && Number.isFinite(msg.size) && msg.size >= 0 ? Math.floor(msg.size) : 0;
        this.#events.started(name, declared);
        const now = this.#now();
        this.#pruneWindow(now);
        const maxConcurrent = this.#options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
        const maxCompleted = this.#options.maxCompletedPerWindow ?? DEFAULT_MAX_COMPLETED_PER_WINDOW;
        if (this.#transfers.size >= maxConcurrent || this.#completed.length >= maxCompleted) {
          this.#events.failed(name, declared, "Too many simultaneous or repeated downloads from this page.");
          return;
        }
        const limit = this.#events.limit();
        const maxBuffered = this.#options.maxBufferedBytes ?? limit * 2;
        if (declared > limit) {
          this.#events.failed(name, declared, downloadLimitError(limit));
          return;
        }
        if (this.#bufferedBytes + declared > maxBuffered) {
          this.#events.failed(name, declared, "Too much data is downloading at once from this page.");
          return;
        }
        this.#transfers.set(id, {
          id,
          name,
          mediaType: typeof msg.mediaType === "string" ? msg.mediaType : "",
          url: typeof msg.url === "string" ? msg.url : "",
          size: 0,
          chunks: [],
        });
        return;
      }
      case "chunk": {
        const transfer = id ? this.#transfers.get(id) : undefined;
        if (!transfer) return;
        if (!this.#events.canContinue()) {
          this.#deleteTransfer(id, transfer);
          this.#events.failed(
            transfer.name,
            transfer.size,
            "The download stopped because the user took over the browser.",
          );
          return;
        }
        const data = typeof msg.data === "string" ? msg.data : "";
        const limit = this.#events.limit();
        const maxBuffered = this.#options.maxBufferedBytes ?? limit * 2;
        const maxB64 = Math.ceil(((limit - transfer.size) * 4) / 3) + 8;
        if (data.length > maxB64) {
          this.#deleteTransfer(id, transfer);
          this.#events.failed(transfer.name, transfer.size, downloadLimitError(limit));
          return;
        }
        const decodedSize = Buffer.byteLength(data, "base64");
        if (transfer.size + decodedSize > limit) {
          this.#deleteTransfer(id, transfer);
          this.#events.failed(transfer.name, transfer.size + decodedSize, downloadLimitError(limit));
          return;
        }
        if (this.#bufferedBytes + decodedSize > maxBuffered) {
          this.#deleteTransfer(id, transfer);
          this.#events.failed(
            transfer.name,
            transfer.size + decodedSize,
            "Too much data is downloading at once from this page.",
          );
          return;
        }
        const bytes = new Uint8Array(Buffer.from(data, "base64"));
        if (bytes.length === 0) return;
        transfer.chunks.push(bytes);
        transfer.size += bytes.length;
        this.#bufferedBytes += bytes.length;
        return;
      }
      case "end": {
        const transfer = id ? this.#transfers.get(id) : undefined;
        if (!transfer) return;
        this.#deleteTransfer(id, transfer);
        if (!this.#events.canContinue()) {
          this.#events.failed(
            transfer.name,
            transfer.size,
            "The download stopped because the user took over the browser.",
          );
          return;
        }
        const now = this.#now();
        this.#pruneWindow(now);
        const limit = this.#events.limit();
        const maxCompleted = this.#options.maxCompletedPerWindow ?? DEFAULT_MAX_COMPLETED_PER_WINDOW;
        const maxCompletedBytes = this.#options.maxCompletedBytesPerWindow ?? limit * 4;
        if (this.#completed.length >= maxCompleted || this.#windowBytes() + transfer.size > maxCompletedBytes) {
          this.#events.failed(
            transfer.name,
            transfer.size,
            "Too many simultaneous or repeated downloads from this page.",
          );
          return;
        }
        const file = new Uint8Array(transfer.size) as Uint8Array<ArrayBuffer>;
        let offset = 0;
        for (const chunk of transfer.chunks) {
          file.set(chunk, offset);
          offset += chunk.length;
        }
        this.#completed.push({ at: now, bytes: transfer.size });
        this.#events.completed({
          name: transfer.name,
          size: transfer.size,
          mediaType: transfer.mediaType || "application/octet-stream",
          file,
        });
        return;
      }
      case "abort": {
        const transfer = id ? this.#transfers.get(id) : undefined;
        if (!transfer) return;
        this.#deleteTransfer(id, transfer);
        const reason = typeof msg.reason === "string" ? msg.reason.trim().slice(0, 200) : "";
        const error =
          reason === "limit"
            ? downloadLimitError(this.#events.limit())
            : reason
              ? `The download was interrupted: ${reason}`
              : "The download was interrupted.";
        this.#events.failed(transfer.name, transfer.size, error);
        return;
      }
      case "hint": {
        if (!this.#events.canContinue()) return;
        const url = typeof msg.url === "string" ? msg.url.trim() : "";
        if (!/^https?:/i.test(url)) return;
        const name = sanitizeDownloadName(msg.name, "") || downloadNameFromUrl(url) || "download";
        this.#events.hinted({ url, name, at: this.#now() });
        return;
      }
    }
  }

  /** Stop in-flight transfers (for example on takeover) and report each as interrupted. */
  abortActive(error: string): void {
    const transfers = [...this.#transfers.values()];
    this.#transfers.clear();
    this.#bufferedBytes = 0;
    for (const transfer of transfers) this.#events.failed(transfer.name, transfer.size, error);
  }

  /** Drop in-flight transfers without reporting (window closed or browser lost). */
  clear(): void {
    this.#transfers.clear();
    this.#bufferedBytes = 0;
  }
}
