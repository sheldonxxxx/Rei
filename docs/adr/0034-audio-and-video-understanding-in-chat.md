# Audio and video understanding in Rei chat

Status: accepted (2026-12-18). Amends [ADR 0029](0029-audio-input-is-a-chat-model-capability.md).

ADR 0029 restricted the `audioInput` capability flag to Chat Completions endpoints and left Rei's own chat turns text-and-image only. OpenAI's `gpt-6.3-astra` now accepts `input_audio` items on the Responses API (over both API keys and Sign in with ChatGPT), and supports agentic video understanding via `video_read`. Meanwhile, `@earendil-works/pi-ai` and `@earendil-works/pi-durable` (`1.10.0`) still model only `TextContent | ImageContent` (`earendil-works/pi#3200`), and OpenAI's hosted `video_read` (`execution: "server"`) is capped at 512 MB and cannot be combined with function tools.

## Decisions

- **Allow `audioInput` on Responses and built-in OpenAI connections.** `takesAudioInput` (`packages/protocol/src/gateway.ts`) now covers all chat providers (`openai`, `openai-compatible` with Chat Completions or Responses, and `gemini`). `GET /transcription/models` reports `api: "responses"` for flagged Responses models, `checkAudioInput` probes `/v1/responses` with a one-second WAV `audio_url`, and `POST /v1/responses` requests carrying `input_audio` receive `GATEWAY_TRANSCRIPTION_TIMEOUT_MS` limits.
- **Keep durable transcripts small; inject `input_audio` deterministically in `onPayload`.** `AttachmentService.modelInput` records a session-authorized `attachment_refs` entry and emits a short `[rei-audio id=… media=… bytes=… duration=…]` marker for audio up to 25 MiB (both with Sandbox on and off). Inside `instrument.ts`'s `onPayload`, `injectAudioInput` resolves only session-authorized markers when the active model has `audioInput` enabled:
  - `openai-responses`: `{ type: "input_audio", audio_url: "data:<mime>;base64,…" }` inline on user items and tool outputs.
  - `openai-completions`: `{ type: "input_audio", input_audio: { data, format } }` on user items, and an adjacent synthetic `role: "user"` message after contiguous `role: "tool"` messages for tool-result audio.
  - Unsupported audio containers transcode deterministically once to mono 16 kHz MP3 via `NodeMediaWorker` and stay cached by `(object_id, format)`.
- **Prioritize prompt-cache stability and clean traces.** Earlier turns keep identical `input_audio` bytes across follow-ups so prefix caching hits, trimming oldest clips only after compaction or an explicit combined-audio-limit error (`AudioTrimState`, up to 3 retries). `StepRecorder.capture` computes `requestItemHashes` on the exact payload first, then replaces raw base64 audio with an `omitted-base64;sha256=…` stub before writing to `traceBlobs`. Switching to a non-audio model mid-chat omits injection and falls back cleanly to the text marker.
- **Local `ffmpeg`-backed `video_read` tool for arbitrary-size video.** Both `control` and `exec` images ship `ffmpeg` / `ffprobe`. The built-in `video_read` tool (`read_internal`) inspects metadata first and extracts bounded frame ranges (`ImageContent` fitted via `fitImage`) and MP3 audio slices (stored as non-promoted session attachments with `[rei-audio …]` markers when the active model supports audio, or omitted with an explicit note otherwise). Attachment/Library sources stream to a disk LRU spool on the control plane without buffering into Node RAM; workspace `path` sources execute `ffprobe`/`ffmpeg` directly in `ExecutionEnv`.

## Considered and not done

- **Forking `pi-ai` / `pi-durable` for `AudioContent` and `video_read (client)`.** Deferred until upstream `pi-ai` lands native audio/video items (`earendil-works/pi#3200`). Because durable sessions hold stable attachment references, Rei can migrate cleanly without rewriting stored chats.
- **OpenAI hosted `video_read` (`execution: "server"`).** Rejected for main Rei chat because OpenAI forbids combining it with client function tools and caps uploads at 512 MB.

## Consequences

- Flagged models (`gpt-6.3-astra`, Gemini, custom audio models) hear audio attachments and `video_read` audio slices natively in Rei chat, while non-audio models still inspect video frames via `video_read` without HTTP 400 errors.
- `ffmpeg` and `ffprobe` are required in `control` and `exec` images (bare-metal hosts without `ffmpeg` return a clear `MediaBinaryMissingError`).
