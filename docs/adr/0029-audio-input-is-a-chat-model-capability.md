# Audio input is a chat-model capability

Status: accepted (2026-12-10). Amends [ADR 0028](0028-transcription-providers-in-the-gateway.md); amended by [ADR 0030](0030-gemini-is-a-provider.md) and [ADR 0034](0034-audio-and-video-understanding-in-chat.md) (Responses endpoints and Rei chat audio). Caller guide: [docs/gateway-callers.md](../gateway-callers.md#transcription-models).

ADR 0028 gave transcription providers two request shapes: OpenAI's audio API and Chat Completions with `input_audio` parts. The second one is not a speech-to-text API: it is an ordinary chat model that also accepts audio, such as Gemini through its OpenAI-compatible endpoint. Saving it as a transcription connection meant a second copy of the same endpoint and key next to its chat connection, and a model that Rei could not use for chat. Audio input is now a flag on the chat model itself.

## Decisions

- **A per-model `audioInput` flag on chat connections.** It is stored on the connection (`audioInput`, a list of model IDs) next to the models' other details, and edited in **Settings → Models → Audio input**. A save that omits it keeps the stored flags, so a model scan or a rename does not wipe them; a model that is no longer listed loses its flag.
- **Chat Completions endpoints only.** Only `openai-compatible` connections with the Chat Completions API (`api` omitted or `chat`) can carry the flag (`takesAudioInput`). The Responses API takes no audio input, so Responses endpoints and the ChatGPT sign-in never show or accept it. An endpoint switched to Responses drops its flags.
- **An audio check.** An admin route sends the model a one-second generated WAV (16 kHz, 16-bit mono) as an `input_audio` part with a short prompt to `${baseUrl}/chat/completions`. A 2xx answer with a chat reply turns the flag on; otherwise the provider's error message is shown, never the body of an authentication error, and always redacted. It is labelled a smoke check: an endpoint that silently ignores audio still passes. The call is written to the call log as Rei's own.
- **The listing keeps its contract.** `GET /transcription/models` returns transcription connections' models as `api: "transcriptions"` and flagged chat models as `api: "chat"`, with the same `id`, `provider`, `providerName` and `model` fields.
- **The transcription kind keeps one API.** It serves only `POST /v1/audio/transcriptions` and `GET /v1/models`; `transcriptionApi` is removed from the protocol, the gateway and Settings. No saved connection used the chat shape, so there is no migration.
- **Long limits chosen by the body.** A `POST /v1/chat/completions` call to a Chat Completions endpoint whose JSON body has an `input_audio` content part gets the transcription limits (`GATEWAY_TRANSCRIPTION_TIMEOUT_MS` for the header wait, idle limit and ceiling). The gateway learns this only after reading the body, so a capped call's ceiling is re-armed then, counted from the start of the call. A body too large to parse is searched for `"input_audio"` instead. Other chat calls keep the normal limits.
- **Rei's own chats do not change.** A flagged model is still an ordinary chat model for Rei's runtime and pickers.

## Considered and not done

- **Keeping the chat shape on the transcription kind.** It duplicates connections and keys and hides the model from Rei's chats.
- **Detecting audio support from the provider's model list.** Model lists do not say which models take audio, and the check gives a direct answer.
- **Raising the limits for every call to a flagged model.** A text-only chat call to the same model would then hold a slot for 15 minutes when stuck.

## Consequences

- Gemini is set up once, as a Chat Completions custom endpoint, and its models can serve both Rei's chats and outside callers' audio.
- The check proves only that the endpoint accepts an `input_audio` part, not that the model understood it.
