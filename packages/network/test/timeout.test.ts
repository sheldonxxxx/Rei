import { describe, expect, it } from "vitest";
import { isTimeoutError } from "../src/timeout.ts";

describe("isTimeoutError", () => {
  it.each([
    ["TimeoutError", Object.assign(new Error("timed out"), { name: "TimeoutError" })],
    ["HeadersTimeoutError", Object.assign(new Error("headers"), { name: "HeadersTimeoutError" })],
    ["BodyTimeoutError", Object.assign(new Error("body"), { name: "BodyTimeoutError" })],
    ["ConnectTimeoutError", Object.assign(new Error("connect"), { name: "ConnectTimeoutError" })],
    ["Undici headers code", Object.assign(new Error("headers"), { code: "UND_ERR_HEADERS_TIMEOUT" })],
    ["Undici body code", Object.assign(new Error("body"), { code: "UND_ERR_BODY_TIMEOUT" })],
    ["Undici connect code", Object.assign(new Error("connect"), { code: "UND_ERR_CONNECT_TIMEOUT" })],
    ["MCP SDK request timeout", Object.assign(new Error("timeout"), { code: "REQUEST_TIMEOUT" })],
    ["Node socket timeout", Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })],
    ["HTTP 408", Object.assign(new Error("timeout"), { status: 408 })],
  ])("recognizes %s", (_label, cause) => {
    expect(isTimeoutError(cause)).toBe(true);
  });

  it("walks a wrapped cause chain without looping on cycles", () => {
    const inner = Object.assign(new Error("headers"), { name: "HeadersTimeoutError" });
    const outer = new Error("fetch failed", { cause: new Error("attempt failed", { cause: inner }) });
    expect(isTimeoutError(outer)).toBe(true);
    const cyclic = new Error("fetch failed");
    (cyclic as { cause?: unknown }).cause = cyclic;
    expect(isTimeoutError(cyclic)).toBe(false);
  });

  it.each([
    ["a cancellation AbortError", Object.assign(new Error("cancelled"), { name: "AbortError" })],
    ["an ordinary error", new Error("connection refused")],
    ["a socket error code", Object.assign(new Error("refused"), { code: "ECONNREFUSED" })],
    ["a non-object", "timeout"],
    ["null", null],
  ])("does not classify %s", (_label, cause) => {
    expect(isTimeoutError(cause)).toBe(false);
  });
});
