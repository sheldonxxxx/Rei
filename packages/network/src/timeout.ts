// Timeout classification shared by Node hosts and core services. Errors may arrive wrapped by the MCP SDK, fetch
// implementations (Undici's headers/body/connect timers) or Node sockets, so walk the cause chain once.

const TIMEOUT_NAMES = new Set([
  "TimeoutError",
  "AbortError",
  "HeadersTimeoutError",
  "BodyTimeoutError",
  "ConnectTimeoutError",
]);

const TIMEOUT_CODES = new Set([
  "REQUEST_TIMEOUT", // MCP SDK SdkErrorCode.RequestTimeout
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
]);

/** Whether an error or one of its causes is a request timeout or timeout abort (not an ordinary connection failure). */
export function isTimeoutError(cause: unknown): boolean {
  const seen = new Set<object>();
  let current: unknown = cause;
  while (current !== null && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const record = current as { name?: unknown; code?: unknown; status?: unknown; cause?: unknown };
    if (typeof record.name === "string" && TIMEOUT_NAMES.has(record.name)) return true;
    if (typeof record.code === "string" && TIMEOUT_CODES.has(record.code)) return true;
    if (record.status === 408) return true;
    current = record.cause;
  }
  return false;
}
