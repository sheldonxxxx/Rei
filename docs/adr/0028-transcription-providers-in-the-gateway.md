# Transcription providers live in the gateway

Status: accepted (2026-12-10), amended by [ADR 0029](0029-audio-input-is-a-chat-model-capability.md): the `chat` request shape moved to chat models flagged for audio input. Caller guide: [docs/gateway-callers.md](../gateway-callers.md#transcription-models).

An outside caller that turns audio into text used to keep its own speech-to-text settings: a base URL, an API key and which API the provider speaks. That put a second copy of provider credentials outside the gateway, which [ADR 0018](0018-the-gateway-serves-several-callers.md) exists to avoid. Speech-to-text providers are now saved in the gateway and managed in **Settings → Providers → Transcription**, and a caller keeps only `provider/model` ids.

## Decisions

- **A provider kind of its own, `transcription`.** It is saved like a custom endpoint (name, base URL, write-only key, scanned or typed model IDs) and, like every connection, can never change kind. A separate kind keeps speech models out of Rei's chat model pickers and out of the agent runtime: only `openai` and `openai-compatible` connections become Rei models (`isChatProviderKind`).
- **Two request shapes, stored as `transcriptionApi`.** `transcriptions` is OpenAI's multipart `POST /audio/transcriptions`. `chat` is Chat Completions with `input_audio` content parts. Gemini is used through its OpenAI-compatible endpoint with the `chat` shape (`response_format` with a JSON schema, `reasoning_effort`, `service_tier: "flex"`), so the gateway carries no provider-native code.
- **Pass-through routing, restricted by path.** A call names the connection in `x-rei-provider-id` and goes to `${baseUrl}/<rest>` with the key added and the body unchanged, multipart included. Only `POST /v1/audio/transcriptions`, `POST /v1/chat/completions` and `GET /v1/models` are served for this kind; any other path is `400 wrong_provider_type`, and `x-rei-upstream` is refused, so a saved key only ever reaches the paths it was saved for. A stored key is also not sent to a changed base URL: changing the URL needs the key again.
- **The `models` scope and the provider budget, unchanged.** A transcription is a model call: it needs `models`, counts against the caller's cap for that provider id, and is written to the call log. For a multipart body the gateway reads the `model` form field (walking the parts by boundary, never inside a file part) so the record names the model.
- **Long time limits for this kind only.** A non-streaming transcription sends its headers only when it is finished, and a flex-tier call can take up to 15 minutes. For transcription connections `GATEWAY_TRANSCRIPTION_TIMEOUT_MS` (default 900 000) is the wait for response headers, the idle limit and, for a caller with a cap, the call's ceiling in place of `GATEWAY_CAPPED_CALL_MAX_MS`. The slot is still released when the call ends. Chat calls keep their limits; the header wait for them was raised from 15 s to 30 s (`GATEWAY_CONNECT_TIMEOUT_MS`).
- **A caller-facing listing.** `GET /transcription/models` (scope `models`, on both listeners) returns `{ models: [{ id, provider, providerName, model, api }] }` for every connected transcription provider, so a caller learns which request shape each model takes without seeing a URL or a key.

## Considered and not done

- **Reusing `openai-compatible` with a flag.** Every place that lists chat models would have to learn the flag, and forgetting one would offer a speech model as a chat model. A kind is checked in one helper.
- **A new `transcription` scope.** Speech-to-text is a model call with the same credentials and budgets; a scope would add a grant without adding protection.
- **Gemini's native API.** It would need request and response translation in the gateway. The OpenAI-compatible endpoint covers audio input, structured output and the flex tier.
- **Raising the limits for every call.** A 15-minute header wait would let a stuck chat call hold a slot for that long; only this kind needs it.

## Consequences

- Callers drop their own speech-to-text keys and settings; after a redeploy the owner adds the providers once in Settings → Providers → Transcription.
- A long transcription holds one slot of the caller's provider budget for its whole duration. A caller that runs several at once needs a cap to match.
