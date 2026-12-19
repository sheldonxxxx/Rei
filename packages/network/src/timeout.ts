// Timeout classification shared by Node hosts and core services. Errors may arrive wrapped by the MCP SDK, fetch
// implementations (Undici's headers/body/connect timers) or Node sockets, so walk the cause chain once.

const TIMEOUT_NAMES = new Set(["TimeoutError", "HeadersTimeoutError", "BodyTimeoutError", "ConnectTimeoutError"]);

const TIMEOUT_CODES = new Set([
  "REQUEST_TIMEOUT", // MCP SDK SdkErrorCode.RequestTimeout
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
]);

/** An error and its cause chain, avoiding cycles. */
export function* errorCauses(cause: unknown): Generator<object> {
  const seen = new Set<object>();
  let current = cause;
  while (current !== null && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    yield current;
    current = "cause" in current ? (current as { cause?: unknown }).cause : undefined;
  }
}

/** Whether an error or one of its causes is a request timeout (not a cancellation or connection failure). */
export function isTimeoutError(cause: unknown): boolean {
  for (const item of errorCauses(cause)) {
    const record = item as { name?: unknown; code?: unknown; status?: unknown };
    if (typeof record.name === "string" && TIMEOUT_NAMES.has(record.name)) return true;
    if (typeof record.code === "string" && TIMEOUT_CODES.has(record.code)) return true;
    if (record.status === 408) return true;
  }
  return false;
}
