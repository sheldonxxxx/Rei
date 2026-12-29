// Secret redaction for page-derived inspection data (browser_network / browser_console). It scrubs known sensitive
// field/header/query names and remembers every string secret it scrubbed (8+ characters), so the same value is also
// redacted when it later appears in a URL, an ordinary JSON field, a body snippet or a console message.
import type { ConsoleEntry, NetworkEntry } from "./driver.ts";

export const REDACTED = "[REDACTED]";
export const MIN_CACHED_SECRET = 8;
export const MAX_CACHED_SECRETS = 256;
const MAX_URL_CHARS = 16_384;
const MAX_HEADER_CHARS = 16_384;

const KEY_VALUE_PATTERN =
  /(?:"([A-Za-z0-9_.-]{1,128})"|'([A-Za-z0-9_.-]{1,128})'|(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{1,128}))([ \t]{0,32}[:=][ \t]{0,32})(?:(Bearer|Basic|Token)[ \t]+)?(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(\[REDACTED\]|(?!\[REDACTED\])[^\s,;&]+))/gi;

const COOKIE_ATTRIBUTES = new Set([
  "domain",
  "path",
  "expires",
  "max-age",
  "maxage",
  "samesite",
  "priority",
  "httponly",
  "secure",
  "partitioned",
]);

const SENSITIVE_PARTS = [
  "authorization",
  "cookie",
  "csrf",
  "xsrf",
  "token",
  "secret",
  "password",
  "passwd",
  "otp",
  "apikey",
  "session",
  "credential",
  "bearer",
  "passcode",
  "privatekey",
  "oauth",
] as const;
const SENSITIVE_EXACT = new Set(["auth", "pwd", "sid", "jwt"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether a header, query parameter or JSON field name normally carries a credential. */
export function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (normalized === "") return false;
  if (SENSITIVE_EXACT.has(normalized)) return true;
  return SENSITIVE_PARTS.some((part) => normalized.includes(part));
}

const safeDecode = (value: string): string => {
  try {
    return decodeURIComponent(value.replaceAll("+", " "));
  } catch {
    return value;
  }
};

const looksJson = (text: string): boolean => /^[\[{]/.test(text.trim());
const looksForm = (text: string): boolean => /^[^\s=&]+=[^\s&]*(?:&[^\s=&]+=[^\s&]*)+$/.test(text.trim());

/** Redacts sensitive values from headers, URLs, JSON/form bodies, objects and free text. Stateful per window. */
export class SecretRedactor {
  readonly #secrets = new Set<string>();
  #ordered: string[] | undefined;

  /** Number of distinct secret strings remembered for cross-redaction (tests/diagnostics). */
  get cachedCount(): number {
    return this.#secrets.size;
  }

  #remember(raw: string): void {
    const value = raw.trim();
    if (value.length < MIN_CACHED_SECRET || value === REDACTED || value.includes(REDACTED)) return;
    if (this.#secrets.has(value)) return;
    if (this.#secrets.size >= MAX_CACHED_SECRETS) {
      const oldest = this.#secrets.values().next().value as string | undefined;
      if (oldest !== undefined) this.#secrets.delete(oldest);
    }
    this.#secrets.add(value);
    this.#ordered = undefined;
  }

  #rememberValue(value: unknown): void {
    if (typeof value === "string") this.#remember(value);
    else if (Array.isArray(value)) for (const item of value) this.#rememberValue(item);
    else if (isRecord(value)) for (const item of Object.values(value)) this.#rememberValue(item);
  }

  #rememberSensitive(key: string, value: unknown): void {
    if (typeof value === "string") {
      if (/cookie/i.test(key)) {
        // Cookie / Set-Cookie values are name=value pairs; attributes like Domain, Path and Expires are not secrets.
        for (const line of value.split(/\r?\n/)) {
          for (const part of line.split(";")) {
            const eq = part.indexOf("=");
            if (eq < 0) continue;
            const name = part.slice(0, eq).trim().toLowerCase();
            if (name === "" || COOKIE_ATTRIBUTES.has(name)) continue;
            this.#remember(part.slice(eq + 1));
          }
        }
        return;
      }
      this.#remember(value);
      const scheme = /^(?:bearer|basic|digest|token)\s+(.+)$/i.exec(value.trim());
      if (scheme?.[1]) this.#remember(scheme[1]);
    } else {
      this.#rememberValue(value);
    }
  }

  #replaceCached(text: string): string {
    if (this.#secrets.size === 0) return text;
    this.#ordered ??= [...this.#secrets].sort((a, b) => b.length - a.length);
    let out = text;
    for (const secret of this.#ordered) out = out.replaceAll(secret, REDACTED);
    return out;
  }

  #redactKeyValues(text: string): string {
    if (!text.includes(":") && !text.includes("=")) return text;
    KEY_VALUE_PATTERN.lastIndex = 0;
    return text.replace(KEY_VALUE_PATTERN, (match, dqKey, sqKey, bareKey, sep, scheme, dqValue, sqValue, bareValue) => {
      const key = (dqKey ?? sqKey ?? bareKey) as string | undefined;
      if (key === undefined || !isSensitiveKey(key)) return match;
      const value = (dqValue ?? sqValue ?? bareValue ?? "") as string;
      this.#rememberSensitive(key, value);
      const keyPart = dqKey !== undefined ? `"${key}"` : sqKey !== undefined ? `'${key}'` : key;
      const quote = dqValue !== undefined ? '"' : sqValue !== undefined ? "'" : "";
      return `${keyPart}${sep}${scheme ? `${scheme} ` : ""}${quote}${REDACTED}${quote}`;
    });
  }

  /** Redacts cached secrets and inline credential patterns in a free-text string. */
  redactString(value: string): string {
    let out = this.#replaceCached(value);
    out = this.#redactKeyValues(out);
    out = out.replace(/\b(Bearer|Basic|Token)[ \t]+([A-Za-z0-9._~+/=-]{8,})/gi, (_match, scheme, token) => {
      this.#remember(token);
      return `${scheme} ${REDACTED}`;
    });
    return this.#replaceCached(out);
  }

  /** Redacts sensitive query parameters and userinfo, then any remembered secret anywhere in the URL. */
  redactUrl(value: string): string {
    const bounded = value.length > MAX_URL_CHARS ? value.slice(0, MAX_URL_CHARS) : value;
    let out = bounded.replace(/^([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/i, (_match, scheme: string, auth: string) => {
      const colon = auth.indexOf(":");
      if (colon >= 0) this.#remember(auth.slice(colon + 1));
      this.#remember(auth);
      return `${scheme}${REDACTED}@`;
    });
    // A key holds no `?` but may end in some, so every place a match can start is tried once.
    out = out.replace(/([?&#])([^?=#&\s]+\?*)=([^&#\s]*)/g, (match, sep: string, rawKey: string, rawValue: string) => {
      const key = safeDecode(rawKey);
      if (!isSensitiveKey(key)) return match;
      const decoded = safeDecode(rawValue);
      this.#rememberSensitive(key, decoded);
      if (decoded !== rawValue) this.#remember(rawValue);
      return `${sep}${rawKey}=${REDACTED}`;
    });
    return this.redactString(out);
  }

  /** Sensitive header values become `[REDACTED]`; other headers have remembered secrets/inline patterns scrubbed. */
  redactHeaders(headers: Record<string, string | string[] | undefined> | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    if (!headers) return out;
    for (const [name, raw] of Object.entries(headers)) {
      const joined = Array.isArray(raw) ? raw.join(", ") : raw === undefined ? "" : String(raw);
      const value = joined.length > MAX_HEADER_CHARS ? joined.slice(0, MAX_HEADER_CHARS) : joined;
      if (isSensitiveKey(name)) {
        this.#rememberSensitive(name, value);
        out[name] = REDACTED;
      } else {
        out[name] = this.redactString(value);
      }
    }
    return out;
  }

  /** Recursively redacts sensitive object fields (replacing their values) and scrubs strings everywhere else. */
  redactData(value: unknown): unknown {
    if (typeof value === "string") return this.redactString(value);
    if (Array.isArray(value)) return value.map((item) => this.redactData(item));
    if (isRecord(value)) {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) {
        if (isSensitiveKey(key)) {
          this.#rememberSensitive(key, item);
          out[key] = REDACTED;
        } else {
          out[key] = this.redactData(item);
        }
      }
      return out;
    }
    return value;
  }

  /** Redacts a JSON, form-urlencoded or plain-text request/response body snippet. */
  redactBody(body: string, contentType?: string): string {
    if (body === "") return "";
    const trimmed = body.trim();
    if (/json/i.test(contentType ?? "") || looksJson(trimmed)) {
      try {
        return JSON.stringify(this.redactData(JSON.parse(trimmed) as unknown));
      } catch {
        // Truncated or malformed JSON falls through to text/key-value scrubbing.
      }
    }
    if (/x-www-form-urlencoded/i.test(contentType ?? "") || looksForm(trimmed)) {
      return trimmed
        .split("&")
        .map((pair) => {
          const eq = pair.indexOf("=");
          if (eq < 0) return this.redactString(pair);
          const key = safeDecode(pair.slice(0, eq));
          if (!isSensitiveKey(key)) return this.redactString(pair);
          const rawValue = pair.slice(eq + 1);
          const decoded = safeDecode(rawValue);
          this.#rememberSensitive(key, decoded);
          if (decoded !== rawValue) this.#remember(rawValue);
          return `${pair.slice(0, eq)}=${REDACTED}`;
        })
        .join("&");
    }
    return this.redactString(body);
  }
}

function headerValue(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return value;
  }
  return undefined;
}

function redactNetworkPass(redactor: SecretRedactor, entry: NetworkEntry): NetworkEntry {
  const out: NetworkEntry = {
    ...entry,
    url: redactor.redactUrl(entry.url),
  };
  if (entry.requestHeaders) out.requestHeaders = redactor.redactHeaders(entry.requestHeaders);
  if (entry.responseHeaders) out.responseHeaders = redactor.redactHeaders(entry.responseHeaders);
  if (entry.requestBody !== undefined) {
    out.requestBody = redactor.redactBody(entry.requestBody, headerValue(entry.requestHeaders, "content-type"));
  }
  if (entry.responseBody !== undefined) {
    out.responseBody = redactor.redactBody(
      entry.responseBody,
      entry.mimeType ?? headerValue(entry.responseHeaders, "content-type"),
    );
  }
  if (entry.failed !== undefined) out.failed = redactor.redactString(entry.failed);
  return out;
}

/** Redacts all fields of a network capture (two passes so a secret first found in a body also scrubs its URL). */
export function redactNetworkEntry(redactor: SecretRedactor, entry: NetworkEntry): NetworkEntry {
  return redactNetworkPass(redactor, redactNetworkPass(redactor, entry));
}

export function redactConsoleEntry(redactor: SecretRedactor, entry: ConsoleEntry): ConsoleEntry {
  return {
    ...entry,
    text: redactor.redactString(entry.text),
    ...(entry.url !== undefined ? { url: redactor.redactUrl(entry.url) } : {}),
  };
}
