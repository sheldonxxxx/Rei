import { describe, expect, it } from "vitest";
import {
  classifyProviderFailure,
  GATEWAY_RETRIES,
  PROVIDER_RETRIES,
  RETRY_AFTER_MAX_MS,
  RETRY_HINT_TTL_MS,
  retryHints,
  retryPolicyFor,
  SLOW_START_RETRIES,
  UNREACHABLE_GAP_MAX_MS,
  UNREACHABLE_RETRIES,
} from "../src/pi/retry-policy.ts";

const base = { enabled: true, maxRetries: 2, baseDelayMs: 2_000, maxAgentDelayMs: 15_000 };
const now = 1_000_000;

describe("classifyProviderFailure", () => {
  it("tells our own waits, provider responses, unreachable hosts and certificates apart", () => {
    expect(classifyProviderFailure("provider_error: HTTP 504: upstream_timeout")).toBe("provider");
    expect(classifyProviderFailure("provider_error: HTTP 504: the upstream timed out")).toBe("provider");
    expect(classifyProviderFailure("provider_error: HTTP 500: server_error")).toBe("other");
    expect(classifyProviderFailure("provider_error: HTTP 429: rate_limited")).toBe("other");
    expect(classifyProviderFailure("gateway_start_timeout: the upstream did not answer")).toBe("slow-start");
    expect(
      classifyProviderFailure("deadline_exceeded: timed out waiting for the first response event within 120 s"),
    ).toBe("slow-start");
    expect(
      classifyProviderFailure("deadline_exceeded: timed out waiting for the next response event within 60 s"),
    ).toBe("slow-start");
    expect(classifyProviderFailure("deadline_exceeded: the call took longer than 600 s")).toBe("other");
    expect(classifyProviderFailure("provider_error: HTTP 502: upstream_unreachable")).toBe("unreachable");
    expect(classifyProviderFailure("getaddrinfo ENOTFOUND opencode.ai")).toBe("unreachable");
    expect(classifyProviderFailure("gateway_unavailable: could not reach the model gateway: fetch failed")).toBe(
      "gateway",
    );
    expect(classifyProviderFailure("CERT_HAS_EXPIRED certificate has expired")).toBe("certificate");
    expect(classifyProviderFailure("certificate verify failed")).toBe("certificate");
    expect(classifyProviderFailure("context_too_large: too many tokens")).toBe("other");
    expect(classifyProviderFailure(undefined)).toBe("other");
  });

  it("does not read a status inside a request id or a token count as a 504", () => {
    expect(classifyProviderFailure("request req_504abc failed with 1x504 tokens")).toBe("other");
  });
});

describe("retryPolicyFor", () => {
  it("leaves the user's policy alone for an ordinary failure", () => {
    expect(retryPolicyFor(base, { kind: "other", at: now }, now)).toEqual(base);
  });

  it("gives a provider 5xx or 504 opencode's ten retries and a 10 s cap", () => {
    expect(retryPolicyFor(base, { kind: "provider", at: now }, now)).toEqual({
      ...base,
      maxRetries: PROVIDER_RETRIES,
      maxAgentDelayMs: 10_000,
    });
  });

  it("keeps a user's shorter retry cap for provider failures", () => {
    expect(
      retryPolicyFor({ ...base, maxAgentDelayMs: 4_000 }, { kind: "provider", at: now }, now).maxAgentDelayMs,
    ).toBe(4_000);
  });

  it("never shortens a user's longer first delay", () => {
    const slow = { ...base, baseDelayMs: 60_000 };
    expect(retryPolicyFor(slow, { kind: "provider", at: now }, now).maxAgentDelayMs).toBe(60_000);
    expect(retryPolicyFor(slow, { kind: "slow-start", at: now }, now).maxAgentDelayMs).toBe(60_000);
  });

  it("gives our own header wait only three retries", () => {
    expect(retryPolicyFor(base, { kind: "slow-start", at: now }, now).maxRetries).toBe(SLOW_START_RETRIES);
  });

  it("gives an unreachable host a long budget and a 30 s gap", () => {
    expect(retryPolicyFor(base, { kind: "unreachable", at: now }, now)).toMatchObject({
      maxRetries: UNREACHABLE_RETRIES,
      maxAgentDelayMs: UNREACHABLE_GAP_MAX_MS,
    });
  });

  it("waits minutes for a gateway that does not answer, in gaps short enough to notice its return", () => {
    const policy = retryPolicyFor(base, { kind: "gateway", at: now }, now);
    expect(policy).toMatchObject({ maxRetries: GATEWAY_RETRIES, maxAgentDelayMs: 10_000 });
    let waited = 0;
    for (let i = 0; i < policy.maxRetries; i++) waited += Math.min(policy.baseDelayMs * 2 ** i, policy.maxAgentDelayMs);
    expect(waited).toBeGreaterThan(4 * 60_000);
    expect(waited).toBeLessThan(6 * 60_000);
  });

  it("does not retry a provider that is not connected", () => {
    const kind = classifyProviderFailure("provider_error: HTTP 503: not_signed_in: Connect a model provider");
    expect(kind).toBe("not-connected");
    expect(retryPolicyFor(base, { kind, at: now }, now)).toMatchObject({ enabled: false });
  });

  it("stops retrying a certificate failure", () => {
    expect(retryPolicyFor(base, { kind: "certificate", at: now }, now)).toMatchObject({ enabled: false });
  });

  it("uses a provider's retry-after as the exact delay, clamped to fifteen minutes", () => {
    expect(retryPolicyFor(base, { kind: "provider", at: now, retryAfterMs: 4_000 }, now)).toMatchObject({
      baseDelayMs: 4_000,
      maxAgentDelayMs: 4_000,
    });
    expect(retryPolicyFor(base, { kind: "provider", at: now, retryAfterMs: 99 * 60_000 }, now).baseDelayMs).toBe(
      RETRY_AFTER_MAX_MS,
    );
  });

  it("never retries when the user turned retry off", () => {
    const off = { ...base, enabled: false };
    expect(retryPolicyFor(off, { kind: "provider", at: now }, now)).toBe(off);
  });

  it("ignores a hint left by an older call or stamped in the future", () => {
    expect(retryPolicyFor(base, { kind: "provider", at: now - RETRY_HINT_TTL_MS - 1 }, now)).toBe(base);
    expect(retryPolicyFor(base, { kind: "provider", at: now + 1 }, now)).toBe(base);
  });
});

describe("retryHints", () => {
  it("records the last failure and answers each settings read with its policy", () => {
    const hints = retryHints();
    expect(hints.policy(base, now)).toBe(base);
    hints.record({ kind: "provider", at: now, retryAfterMs: 3_000 });
    expect(hints.policy(base, now).baseDelayMs).toBe(3_000);
    hints.record(undefined);
    expect(hints.policy(base, now)).toBe(base);
  });
});
