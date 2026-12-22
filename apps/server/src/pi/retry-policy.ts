/**
 * Retry policy for a model call, shaped after opencode's `packages/core/src/model-retry.ts`:
 * one backoff schedule (exponential from the configured base, capped) and a budget that depends on
 * why the previous attempt failed. Pi owns the retry loop; it reads only `enabled`, `maxRetries`,
 * `baseDelayMs` and `maxAgentDelayMs` from the settings function, so the decision recorded here is
 * what the next attempt uses.
 */

/** The retry settings Pi reads: a policy the host may replace between attempts. */
export interface RetryPolicy {
  enabled: boolean;
  maxRetries: number;
  baseDelayMs: number;
  maxAgentDelayMs: number;
}

/** Why an attempt failed, as far as the retry budget cares. */
export type ProviderFailureKind =
  /** A 408 or 504 the provider sent (or its timeout wording): sending again may work. */
  | "provider"
  /** The wait for response headers, or for the first or next stream event, ran out on our side. */
  | "slow-start"
  /** No network path to the provider's host: DNS, route or interface. */
  | "unreachable"
  /** Nothing answers at the gateway's address: it is stopped, or restarting. */
  | "gateway"
  /** Certificate validation, which another attempt cannot fix. */
  | "certificate"
  /** No credential is stored for the provider: only the user can connect it. */
  | "not-connected"
  /** Anything else; the user's own retry settings apply unchanged. */
  | "other";

export interface ProviderFailure {
  kind: ProviderFailureKind;
  /** `retry-after` / `retry-after-ms` the provider answered with, in milliseconds. */
  retryAfterMs?: number;
  /** When this failure was seen, for ignoring a hint left by an older call. */
  at: number;
}

/** A provider-requested delay never holds a call longer than this (opencode uses the same ceiling). */
export const RETRY_AFTER_MAX_MS = 15 * 60_000;
/** A failure older than this no longer shapes the policy; the next failure replaces it. */
export const RETRY_HINT_TTL_MS = 5 * 60_000;
/** Timeouts of our own wait: each attempt already waited minutes, so only a few fit in a run. */
export const SLOW_START_RETRIES = 3;
/** A 408 or 504 the provider sent: retry it for about as long as opencode does. */
export const PROVIDER_RETRIES = 10;
/** No route at all: the usual cause (a router restart, a dropped VPN) outlasts the general allowance, but a run has its own limit. */
export const UNREACHABLE_RETRIES = 30;
export const UNREACHABLE_GAP_MAX_MS = 30_000;
export const PROVIDER_GAP_MAX_MS = 10_000;
/** The gateway runs beside Rei, so it is usually back in seconds: gaps of at most 10 s, about five minutes in all. */
export const GATEWAY_RETRIES = 30;

const CERTIFICATE =
  /(?:ERR_CERT_|ERR_TLS_CERT_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT|CERT_HAS_EXPIRED|CERT_NOT_YET_VALID|CERT_SIGNATURE_FAILURE|CERT_REVOKED|HOSTNAME_MISMATCH|UNKNOWN_CA|certificate (?:verify|validation) failed|self[ -]signed certificate)/i;
const NOT_CONNECTED = /\bnot_signed_in\b/;
const GATEWAY = /^gateway_unavailable:/;
const UNREACHABLE = /\b(?:ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ENETDOWN|upstream_unreachable)\b/i;
const SLOW_START = /\bgateway_start_timeout\b|\bdeadline_exceeded:\s*timed out\b/i;
const TIMEOUT =
  /\b(?:upstream_timeout|request_timeout|capped_call_timeout|upstream_idle_timeout)\b|(?<![\w.])(?:408|504)(?![\w.])|\btimed? ?out\b|\btimeout\b/i;

/** Reads the failure text Rei records for a model call (see `providerErrorText` and the deadline prefixes). */
export function classifyProviderFailure(text: string | undefined): ProviderFailureKind {
  const value = text ?? "";
  if (CERTIFICATE.test(value)) return "certificate";
  if (NOT_CONNECTED.test(value)) return "not-connected";
  if (GATEWAY.test(value)) return "gateway";
  if (UNREACHABLE.test(value)) return "unreachable";
  if (SLOW_START.test(value)) return "slow-start";
  if (TIMEOUT.test(value)) return "provider";
  return "other";
}

const clampRetryAfter = (ms: number | undefined): number | undefined => {
  if (ms === undefined || !Number.isFinite(ms)) return undefined;
  return Math.min(Math.max(Math.ceil(ms), 0), RETRY_AFTER_MAX_MS);
};

/**
 * The policy for the attempt that follows `hint`. `now` is the same clock that stamped the hint.
 *
 * - A certificate failure disables retrying: nothing about the next attempt changes the trust store. Nor does another
 *   attempt connect a provider that is not connected.
 * - An unreachable host gets its own long budget with a 30 s gap, because the outage behind it usually
 *   outlasts the general allowance; a 2xx or a failure of another kind replaces the hint.
 * - A gateway that does not answer gets as many attempts with a 10 s gap, so a restart or an update of it does not end
 *   the reply being written, and the reply goes on soon after it is back.
 * - A provider-sent 408 or 504 gets ten retries, the schedule opencode uses.
 * - Our own wait for headers or the next stream event timed out, so it gets three. The whole-call cap
 *   is not retried: it is the run's stop, not a slow provider.
 * - A provider's `retry-after` wins over the backoff: the delay is set to it exactly.
 */
export function retryPolicyFor(base: RetryPolicy, hint: ProviderFailure | undefined, now: number): RetryPolicy {
  if (!base.enabled) return base;
  if (hint === undefined || now - hint.at > RETRY_HINT_TTL_MS || hint.at > now) return base;
  if (hint.kind === "certificate" || hint.kind === "not-connected") return { ...base, enabled: false };

  const gap = base.maxAgentDelayMs;
  // A user's longer base delay is never shortened by a budget; only the extra headroom is capped.
  const capped = Math.max(base.baseDelayMs, Math.min(gap, PROVIDER_GAP_MAX_MS));
  const policy =
    hint.kind === "unreachable"
      ? {
          ...base,
          maxRetries: Math.max(base.maxRetries, UNREACHABLE_RETRIES),
          maxAgentDelayMs: Math.max(gap, UNREACHABLE_GAP_MAX_MS),
        }
      : hint.kind === "gateway"
        ? {
            ...base,
            maxRetries: Math.max(base.maxRetries, GATEWAY_RETRIES),
            maxAgentDelayMs: capped,
          }
        : hint.kind === "provider"
          ? {
              ...base,
              maxRetries: Math.max(base.maxRetries, PROVIDER_RETRIES),
              maxAgentDelayMs: capped,
            }
          : hint.kind === "slow-start"
            ? {
                ...base,
                maxRetries: Math.max(base.maxRetries, SLOW_START_RETRIES),
                maxAgentDelayMs: capped,
              }
            : base;

  // Pi's delay is `baseDelayMs * 2 ** (attempt - 1)` capped at `maxAgentDelayMs`. Equal values make
  // every gap exactly the provider's `retry-after`, without changing the loop.
  const retryAfter = clampRetryAfter(hint.retryAfterMs);
  if (retryAfter === undefined) return policy;
  return { ...policy, baseDelayMs: retryAfter, maxAgentDelayMs: retryAfter };
}

/** The per-tree record of the last model failure, read by the settings function Pi calls before each retry. */
export function retryHints(): {
  record(next: ProviderFailure | undefined): void;
  policy(base: RetryPolicy, now: number): RetryPolicy;
} {
  let hint: ProviderFailure | undefined;
  return {
    record(next) {
      hint = next;
    },
    policy(base, now) {
      return retryPolicyFor(base, hint, now);
    },
  };
}
