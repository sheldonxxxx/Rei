// Shared CDP interpretation for on-demand network and console inspection. Drivers own when domains/listeners are
// attached and send the events to BrowserService, which redacts and buffers them per window.
import type { ConsoleEntry, NetworkEntry } from "../browser/driver.ts";

/** Bounded buffers for Chrome's Network domain while inspection is active. */
export const NETWORK_ENABLE_PARAMS = {
  maxTotalBufferSize: 8_000_000,
  maxResourceBufferSize: 2_000_000,
  maxPostDataSize: 16_000,
} as const;

const MAX_REQUEST_BODY_CHARS = 16_000;
const MAX_RESPONSE_BODY_CHARS = 16_000;
const MAX_CAPTURE_BODY_BYTES = 200_000;
const MAX_PENDING_REQUESTS = 200;
const MAX_CONSOLE_TEXT_CHARS = 4_000;

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

const text = (value: unknown): string => (typeof value === "string" ? value : "");

function headersOf(value: unknown): Record<string, string> | undefined {
  const record = asRecord(value);
  const entries = Object.entries(record);
  if (entries.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const [key, raw] of entries) {
    out[key] = typeof raw === "string" ? raw : raw === undefined || raw === null ? "" : JSON.stringify(raw);
  }
  return out;
}

const mergeHeaders = (
  first: Record<string, string> | undefined,
  second: Record<string, string> | undefined,
): Record<string, string> | undefined => {
  if (!first) return second;
  if (!second) return first;
  return { ...first, ...second };
};

const isTextualMime = (mime: string | undefined): boolean => {
  const value = (mime ?? "").toLowerCase();
  return (
    value === "" ||
    value.startsWith("text/") ||
    value.includes("json") ||
    value.includes("xml") ||
    value.includes("javascript") ||
    value.includes("ecmascript") ||
    value.includes("x-www-form-urlencoded") ||
    value.includes("graphql")
  );
};

interface PendingNetwork {
  entry: NetworkEntry;
  sessionId: string | undefined;
  requestTimestamp: number | undefined;
  responseTimestamp: number | undefined;
  responseFinishedAt: number | undefined;
}

export interface CdpNetworkCaptureOptions {
  emit: (entry: NetworkEntry) => void;
  /** Fetches a response body for a completed request (Network.getResponseBody). */
  readBody: (
    requestId: string,
    sessionId: string | undefined,
  ) => Promise<{ body?: unknown; base64Encoded?: unknown } | undefined>;
  now?: () => number;
}

/** Turns CDP Network.* events into complete NetworkEntry values (status, timing, headers and body snippet). */
export class CdpNetworkCapture {
  readonly #pending = new Map<string, PendingNetwork>();
  readonly #emit: (entry: NetworkEntry) => void;
  readonly #readBody: CdpNetworkCaptureOptions["readBody"];
  readonly #now: () => number;

  constructor(options: CdpNetworkCaptureOptions) {
    this.#emit = options.emit;
    this.#readBody = options.readBody;
    this.#now = options.now ?? Date.now;
  }

  clear(): void {
    this.#pending.clear();
  }

  #key(requestId: string, sessionId?: string): string {
    return `${sessionId ?? ""}\u0000${requestId}`;
  }

  onEvent(method: string, params: unknown, sessionId?: string): void {
    const p = asRecord(params);
    switch (method) {
      case "Network.requestWillBeSent": {
        const requestId = text(p.requestId);
        if (requestId === "") return;
        const request = asRecord(p.request);
        const url = text(request.url);
        if (url === "") return;
        const key = this.#key(requestId, sessionId);
        const existing = this.#pending.get(key);
        if (existing) {
          const redirect = asRecord(p.redirectResponse);
          if (Object.keys(redirect).length > 0) {
            existing.responseTimestamp = typeof p.timestamp === "number" ? p.timestamp : undefined;
            this.#applyResponse(existing.entry, redirect);
            const duration = this.#duration(existing);
            if (duration !== undefined) existing.entry.durationMs = duration;
            this.#pending.delete(key);
            this.#emit({ ...existing.entry, responseBody: undefined });
          } else {
            this.#pending.delete(key);
          }
        }
        const headers = headersOf(request.headers);
        const postData = text(request.postData);
        const entry: NetworkEntry = {
          id: requestId,
          url,
          method: text(request.method) || "GET",
          startedAt: this.#now(),
          ...(typeof p.type === "string" ? { resourceType: p.type } : {}),
          ...(headers ? { requestHeaders: headers } : {}),
          ...(postData !== "" ? { requestBody: postData.slice(0, MAX_REQUEST_BODY_CHARS) } : {}),
        };
        this.#pending.set(key, {
          entry,
          sessionId,
          requestTimestamp: typeof p.timestamp === "number" ? p.timestamp : undefined,
          responseTimestamp: undefined,
          responseFinishedAt: undefined,
        });
        if (this.#pending.size > MAX_PENDING_REQUESTS) {
          const oldest = this.#pending.keys().next().value as string | undefined;
          if (oldest !== undefined) this.#pending.delete(oldest);
        }
        return;
      }
      case "Network.requestWillBeSentExtraInfo": {
        const requestId = text(p.requestId);
        const pending = requestId === "" ? undefined : this.#pending.get(this.#key(requestId, sessionId));
        if (!pending) return;
        pending.entry.requestHeaders = mergeHeaders(pending.entry.requestHeaders, headersOf(p.headers));
        return;
      }
      case "Network.responseReceived": {
        const requestId = text(p.requestId);
        const pending = requestId === "" ? undefined : this.#pending.get(this.#key(requestId, sessionId));
        if (!pending) return;
        if (pending.sessionId === undefined && sessionId !== undefined) pending.sessionId = sessionId;
        this.#applyResponse(pending.entry, asRecord(p.response));
        pending.responseTimestamp = typeof p.timestamp === "number" ? p.timestamp : undefined;
        return;
      }
      case "Network.responseReceivedExtraInfo": {
        const requestId = text(p.requestId);
        const pending = requestId === "" ? undefined : this.#pending.get(this.#key(requestId, sessionId));
        if (!pending) return;
        const headers = headersOf(p.headers);
        pending.entry.responseHeaders = mergeHeaders(pending.entry.responseHeaders, headers);
        const status = p.statusCode;
        if (typeof status === "number") pending.entry.status = status;
        return;
      }
      case "Network.loadingFinished": {
        const requestId = text(p.requestId);
        const key = requestId === "" ? undefined : this.#key(requestId, sessionId);
        const pending = key === undefined ? undefined : this.#pending.get(key);
        if (!pending || key === undefined) return;
        this.#pending.delete(key);
        if (pending.sessionId === undefined && sessionId !== undefined) pending.sessionId = sessionId;
        pending.responseFinishedAt = typeof p.timestamp === "number" ? p.timestamp : undefined;
        if (typeof p.encodedDataLength === "number" && p.encodedDataLength >= 0) {
          pending.entry.sizeBytes = Math.round(p.encodedDataLength);
        }
        this.#finish(pending);
        return;
      }
      case "Network.loadingFailed": {
        const requestId = text(p.requestId);
        const key = requestId === "" ? undefined : this.#key(requestId, sessionId);
        const pending = key === undefined ? undefined : this.#pending.get(key);
        if (!pending || key === undefined) return;
        this.#pending.delete(key);
        const error = text(p.errorText) || "failed";
        pending.entry.failed = error;
        pending.responseFinishedAt = typeof p.timestamp === "number" ? p.timestamp : undefined;
        this.#finish(pending, false);
        return;
      }
      default:
        return;
    }
  }

  #applyResponse(entry: NetworkEntry, response: Record<string, unknown>): void {
    const status = response.status;
    if (typeof status === "number") entry.status = status;
    if (typeof response.statusText === "string" && response.statusText !== "") entry.statusText = response.statusText;
    const mime =
      text(response.mimeType) ||
      headersOf(response.headers)?.["content-type"] ||
      headersOf(response.headers)?.["Content-Type"];
    if (mime) entry.mimeType = mime;
    const headers = headersOf(response.headers);
    if (headers) entry.responseHeaders = mergeHeaders(entry.responseHeaders, headers);
    if (typeof response.encodedDataLength === "number" && response.encodedDataLength > 0) {
      entry.sizeBytes = Math.round(response.encodedDataLength);
    }
  }

  #duration(pending: PendingNetwork): number | undefined {
    if (pending.requestTimestamp !== undefined) {
      const end = pending.responseFinishedAt ?? pending.responseTimestamp;
      if (end !== undefined && end >= pending.requestTimestamp)
        return Math.max(0, Math.round((end - pending.requestTimestamp) * 1000));
    }
    const elapsed = this.#now() - pending.entry.startedAt;
    return Number.isFinite(elapsed) && elapsed >= 0 ? Math.round(elapsed) : undefined;
  }

  #finish(pending: PendingNetwork, readBody = true): void {
    const durationMs = this.#duration(pending);
    if (durationMs !== undefined) pending.entry.durationMs = durationMs;
    const shouldRead =
      readBody &&
      pending.entry.failed === undefined &&
      isTextualMime(pending.entry.mimeType) &&
      (pending.entry.sizeBytes === undefined || pending.entry.sizeBytes <= MAX_CAPTURE_BODY_BYTES);
    if (!shouldRead) {
      this.#emit({ ...pending.entry });
      return;
    }
    void this.#readBody(pending.entry.id, pending.sessionId)
      .then((body) => {
        if (body && typeof body.body === "string" && body.body !== "") {
          let value = body.body;
          if (body.base64Encoded === true) {
            try {
              value = Buffer.from(value, "base64").toString("utf8");
            } catch {
              value = "";
            }
          }
          if (value !== "") pending.entry.responseBody = value.slice(0, MAX_RESPONSE_BODY_CHARS);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        this.#emit({ ...pending.entry });
      });
  }
}

function remoteObjectText(value: unknown): string {
  const object = asRecord(value);
  if (typeof object.value === "string") return object.value;
  if (typeof object.value === "number" || typeof object.value === "boolean") return String(object.value);
  if (object.value === null) return "null";
  if (typeof object.unserializableValue === "string") return object.unserializableValue;
  if (typeof object.description === "string" && object.description !== "") return object.description;
  const preview = asRecord(object.preview);
  if (typeof preview.description === "string") return preview.description;
  if (typeof object.type === "string") return object.type;
  return "";
}

function levelFromLog(level: unknown): ConsoleEntry["level"] {
  switch (text(level).toLowerCase()) {
    case "error":
      return "error";
    case "warning":
    case "warn":
      return "warning";
    case "info":
      return "info";
    case "verbose":
    case "debug":
      return "debug";
    default:
      return "other";
  }
}

function levelFromRuntime(type: unknown): ConsoleEntry["level"] {
  switch (text(type).toLowerCase()) {
    case "error":
    case "assert":
      return "error";
    case "warning":
      return "warning";
    case "info":
      return "info";
    case "debug":
    case "verbose":
      return "debug";
    case "log":
      return "log";
    default:
      return "other";
  }
}

function epochMs(timestamp: unknown, fallback: number): number {
  return typeof timestamp === "number" && Number.isFinite(timestamp) && timestamp > 1_000_000_000_000
    ? Math.round(timestamp)
    : fallback;
}

/** Log.entryAdded (browser, CSP, network, security and other log entries). */
export function consoleFromLog(params: unknown, now = Date.now()): ConsoleEntry | undefined {
  const entry = asRecord(asRecord(params).entry);
  const message = text(entry.text);
  if (message === "") return undefined;
  const lineNumber = typeof entry.lineNumber === "number" ? Math.round(entry.lineNumber) + 1 : undefined;
  return {
    level: levelFromLog(entry.level),
    text: message.slice(0, MAX_CONSOLE_TEXT_CHARS),
    at: epochMs(entry.timestamp, now),
    ...(typeof entry.source === "string" ? { source: entry.source } : {}),
    ...(typeof entry.url === "string" && entry.url !== "" ? { url: entry.url } : {}),
    ...(lineNumber !== undefined ? { line: lineNumber } : {}),
  };
}

/** Runtime.consoleAPICalled (console.log/warn/error/info/debug when Runtime is enabled on the session). */
export function consoleFromRuntime(params: unknown, now = Date.now()): ConsoleEntry | undefined {
  const p = asRecord(params);
  const args = Array.isArray(p.args) ? p.args : [];
  const message = args
    .map((arg) => remoteObjectText(arg))
    .filter((part) => part !== "")
    .join(" ");
  if (message === "") return undefined;
  const stackTrace = asRecord(p.stackTrace);
  const call = asRecord(Array.isArray(stackTrace.callFrames) ? stackTrace.callFrames[0] : undefined);
  const url = text(call.url);
  const lineNumber = typeof call.lineNumber === "number" ? Math.round(call.lineNumber) + 1 : undefined;
  return {
    level: levelFromRuntime(p.type),
    text: message.slice(0, MAX_CONSOLE_TEXT_CHARS),
    at: epochMs(p.timestamp, now),
    source: "console",
    ...(url !== "" ? { url } : {}),
    ...(lineNumber !== undefined ? { line: lineNumber } : {}),
  };
}

/** Runtime.exceptionThrown (uncaught page exceptions). */
export function consoleFromException(params: unknown, now = Date.now()): ConsoleEntry | undefined {
  const details = asRecord(asRecord(params).exceptionDetails);
  const exception = asRecord(details.exception);
  const message = text(exception.description) || text(details.text) || "Uncaught exception";
  const url = text(details.url);
  const lineNumber = typeof details.lineNumber === "number" ? Math.round(details.lineNumber) + 1 : undefined;
  return {
    level: "error",
    text: message.slice(0, MAX_CONSOLE_TEXT_CHARS),
    at: epochMs(details.timestamp, now),
    source: "javascript",
    ...(url !== "" ? { url } : {}),
    ...(lineNumber !== undefined ? { line: lineNumber } : {}),
  };
}

/** Console/exception hook payload sent by the on-demand direct-driver page bridge. */
export function consoleFromBinding(payload: unknown, now = Date.now()): ConsoleEntry | undefined {
  if (typeof payload !== "string") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return undefined;
  }
  const p = asRecord(parsed);
  const message = text(p.text);
  if (message === "") return undefined;
  const rawLevel = text(p.level).toLowerCase();
  const level: ConsoleEntry["level"] =
    rawLevel === "warn" || rawLevel === "warning"
      ? "warning"
      : rawLevel === "error" || rawLevel === "info" || rawLevel === "log" || rawLevel === "debug"
        ? rawLevel
        : "other";
  const url = text(p.url);
  const line = typeof p.line === "number" && Number.isFinite(p.line) ? Math.round(p.line) : undefined;
  return {
    level,
    text: message.slice(0, MAX_CONSOLE_TEXT_CHARS),
    at: epochMs(p.at, now),
    source: text(p.source) || "console",
    ...(url !== "" ? { url } : {}),
    ...(line !== undefined ? { line } : {}),
  };
}

/**
 * Reversible main-world console hook for DirectCdpDriver (device tabs): wraps console.* and error/unhandledrejection
 * listeners and sends entries through a per-window Runtime binding. It keeps working until the cleanup expression runs.
 */
export function consoleInspectionScript(binding: string): string {
  return `(() => {
  const token = ${JSON.stringify(binding)};
  try {
    const w = window;
    const hooks = w.__reiConsoleHooks || (w.__reiConsoleHooks = new Map());
    if (hooks.has(token)) return true;
    const format = (value) => {
      try {
        if (typeof value === "string") return value;
        if (value === undefined) return "undefined";
        if (value === null) return "null";
        if (typeof value === "object") {
          if (value instanceof Error) return value.stack || value.message || String(value);
          const seen = new WeakSet();
          const encoded = JSON.stringify(value, (key, item) => {
            if (typeof item === "bigint") return String(item) + "n";
            if (typeof item === "function") return "[Function " + (item.name || "anonymous") + "]";
            if (typeof item === "symbol") return String(item);
            if (item && typeof item === "object") {
              if (seen.has(item)) return "[Circular]";
              seen.add(item);
            }
            return item;
          });
          return encoded === undefined ? String(value) : encoded;
        }
        return String(value);
      } catch {
        try { return String(value); } catch { return "[unserializable]"; }
      }
    };
    let disposed = false;
    let flushTimer;
    const pending = [];
    const flush = () => {
      if (disposed) return;
      const fn = w[token];
      if (typeof fn === "function") {
        while (pending.length > 0) {
          const payload = pending.shift();
          try { fn(payload); } catch {}
        }
        return;
      }
      if (pending.length > 0 && !flushTimer) {
        flushTimer = setTimeout(() => {
          flushTimer = undefined;
          flush();
        }, 50);
      }
    };
    const send = (entry) => {
      try {
        entry.text = String(entry.text == null ? "" : entry.text).slice(0, 4000);
        entry.at = Date.now();
        const payload = JSON.stringify(entry);
        if (typeof w[token] === "function") {
          try { w[token](payload); } catch {}
        } else {
          pending.push(payload);
          if (pending.length > 25) pending.shift();
          flush();
        }
      } catch {}
    };
    const original = {};
    const wrap = (level) => {
      const prior = w.console && w.console[level];
      if (typeof prior !== "function") return;
      original[level] = prior;
      w.console[level] = function (...args) {
        try {
          send({
            source: "console",
            level: level === "warn" ? "warning" : level,
            text: args.map((arg) => format(arg)).join(" "),
            url: String((w.location && w.location.href) || ""),
          });
        } catch {}
        return prior.apply(this, args);
      };
    };
    ["log", "info", "warn", "error", "debug"].forEach(wrap);
    const onError = (event) => {
      try {
        const error = event && event.error;
        const detail = error && (error.stack || error.message) ? String(error.stack || error.message) : String((event && event.message) || "Uncaught error");
        send({
          source: "exception",
          level: "error",
          text: detail,
          url: String((event && event.filename) || (w.location && w.location.href) || ""),
          ...(event && typeof event.lineno === "number" ? { line: event.lineno } : {}),
        });
      } catch {}
    };
    const onRejection = (event) => {
      try {
        const reason = event && event.reason;
        const detail = reason && (reason.stack || reason.message) ? String(reason.stack || reason.message) : format(reason);
        send({
          source: "exception",
          level: "error",
          text: "Unhandled rejection: " + detail,
          url: String((w.location && w.location.href) || ""),
        });
      } catch {}
    };
    w.addEventListener("error", onError, true);
    w.addEventListener("unhandledrejection", onRejection);
    hooks.set(token, () => {
      disposed = true;
      if (flushTimer) clearTimeout(flushTimer);
      pending.length = 0;
      try {
        for (const level of Object.keys(original)) w.console[level] = original[level];
        w.removeEventListener("error", onError, true);
        w.removeEventListener("unhandledrejection", onRejection);
      } catch {}
      hooks.delete(token);
    });
    return true;
  } catch {
    return false;
  }
})()`;
}

/** Restores the original console methods and error listeners in the current document. */
export function consoleInspectionCleanupScript(binding: string): string {
  return `(() => {
  const token = ${JSON.stringify(binding)};
  try {
    const hooks = window.__reiConsoleHooks;
    const remove = hooks && hooks.get(token);
    if (remove) remove();
    return true;
  } catch {
    return false;
  }
})()`;
}
