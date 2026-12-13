# Model-call retries follow the failure

Status: accepted (2026-12-13). Caller guide: [docs/gateway-callers.md](../gateway-callers.md).

A model call through `opencode-go` failed three times at exactly 30 seconds and surfaced "The model provider did not answer in time (HTTP 504)." The 30 seconds were the gateway's general header wait, not the provider's own timeout, and Pi's fixed retry budget (three attempts, two-second base delay) spent all of it inside the same overload window. The fix separates a deadline we chose from an answer the provider sent, gives the retry budget a per-failure shape, and then copies opencode's phase limits so a slow reasoning model is waited for rather than retried from a 2-minute deadline.

## Decisions

- **Model calls use opencode's phase limits.** `POST /v1/chat/completions`, `/v1/responses` and `/v1/messages` wait up to `GATEWAY_MODEL_HEADER_TIMEOUT_MS` (`300000`, 5 minutes) for headers and `GATEWAY_MODEL_IDLE_TIMEOUT_MS` (`900000`, 15 minutes) between body chunks, instead of 30 seconds and 60 seconds (`GATEWAY_CONNECT_TIMEOUT_MS`, `GATEWAY_IDLE_TIMEOUT_MS`) for other calls. Rei's per-model deadlines default to the same 15 minutes for the first and next event, with a two-hour whole-call ceiling standing in for opencode's unlimited total; the run limit still ends a run. All of them are in **Settings → Models**.
- **A local deadline is not an HTTP timeout.** The gateway answers `504 gateway_start_timeout` when its own header wait runs out, and keeps `504 upstream_timeout` for calls that are not model calls. Rei maps the first to `provider_slow_start` ("did not start answering") and does not cite the HTTP status in chat; a 504 the provider actually sent still maps to `provider_timeout`.
- **One retry schedule, several budgets.** Pi's settings function is read before every retry, so Rei records the last failure per tree and returns a policy for it (`apps/server/src/pi/retry-policy.ts`):
  - a 408 or 504 the provider sent: ten retries, the existing exponential schedule capped at 10 seconds (opencode's `ModelRetry` numbers);
  - our own wait for headers or for the first or next stream event: three retries, because each attempt already waited minutes;
  - the whole-call cap: none, because reaching it is the run's stop rather than a slow provider;
  - no network path to the provider's host (`ENOTFOUND`, `EAI_AGAIN`, `ENETUNREACH`, `EHOSTUNREACH`, `ENETDOWN`, `upstream_unreachable`): its own long budget with a 30-second gap, since the outage behind it usually outlasts the general allowance;
  - certificate validation: none, because another attempt cannot change the trust store;
  - anything else, including ordinary 5xx and 429s: the user's settings, unchanged.
- **`retry-after` wins over the backoff.** The gateway records it on the failed step, and the policy sets both the base delay and the cap to it, so Pi waits exactly the provider's delay. It is clamped to 15 minutes.
- **The retry is visible.** The live conversation carries the retry's `at`, and the chat counts down ("Retrying in 8s (attempt 2)…") instead of looking stuck. The attempt counter and event already came from Pi.

## Considered and not done

- **Raising the 30-second limit for every call.** Images, embeddings and reads are not model calls and do not need five minutes; a stuck call would hold a budget slot longer.
- **Retrying every 5xx and 429 ten times.** It changes flows unrelated to the report (a fake gateway that always answers 502 would hold a test run for over a minute) and duplicates calls that may have run. Only the reported 408/504 shape gets the larger budget.
- **Capping retries by wall time instead of attempts.** Pi consumes `maxRetries`, `baseDelayMs` and `maxAgentDelayMs`; a per-tree policy is what its settings function can express. The run limit still bounds the whole run.
- **Retrying the whole-call cap.** Reaching it is our decision to stop, not a transient provider failure; Pi does not retry it, and this change keeps that. A first-event or idle deadline is different: the provider may simply be slow, so it gets the slow-start budget and its message says "timed out" so Pi's classifier treats it as one.

## Consequences

- A slow start between 30 seconds and the model's first-event deadline now succeeds instead of failing.
- A first event or chunk slower than the model's 15-minute deadline retries up to three times and shows the backoff, matching opencode's timeout budget.
- A provider that answers 504 spends up to ten attempts with opencode's backoff before the run fails; the retry's wait is visible in chat.
- A provider host that stops resolving can hold a run for about fifteen minutes, with a 30-second gap between attempts. That matches opencode's separate budget, shortened to leave room under Rei's default 30-minute run limit.
- The gateway's header net (5 minutes) and the server's first-event deadline (15 minutes) mean a provider that never sends headers fails through the gateway first, while a provider that sends headers and then thinks silently gets opencode's 15-minute chunk wait.
