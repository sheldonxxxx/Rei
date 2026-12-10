# Gemini is a provider: chat through its OpenAI-compatible API, images through Interactions

Status: accepted (2026-12-10). Amends [ADR 0029](0029-audio-input-is-a-chat-model-capability.md): a Gemini provider's chat models can carry audio input too. Guide: [docs/images.md](../images.md).

Rei made images only with Codex (`gpt-image-2` through a separate ChatGPT sign-in), and Gemini chat ran through a custom OpenAI-compatible endpoint holding an AI Studio key. Gemini's image models need the same key. A separate image provider would put the key in two places and Gemini in two parts of Settings, so Gemini became one provider kind that serves chat, audio input and images.

## Decisions

- **A `gemini` provider kind.** One connection holds a name, an AI Studio API key, chat models and image models. Its base URL defaults to `https://generativelanguage.googleapis.com/v1beta` and is editable only for tests; a saved key is not sent to a changed base URL. A scan of `GET {base}/models` keeps the models that support `generateContent`, puts IDs with `image` or `banana` in the image list, leaves speech, music, robotics, computer-use, embedding and native-audio models out (listed, not saved) and keeps the reported limits.
- **Chat stays on Chat Completions.** The gateway passes a chat call for a Gemini connection to `${base}/openai/<path after /v1>` with the key as a bearer token. Body, streaming, usage, call log, budgets and the audio-input limits are unchanged, and only `POST /v1/chat/completions` and `GET /v1/models` are allowed. Rei's runtime treats its models as ordinary Chat Completions models whose upstream the gateway derives from the connection, so the gateway refuses an upstream override for them.
- **Images through the Interactions API.** `POST {base}/interactions` with `store: false` and `Api-Revision: 2026-05-20`, the prompt and any references as input parts, and only the options the caller set as `response_format`. A 503 is retried twice (after 5 and 10 seconds). Errors are mapped to codes (sign-in, rate limit, busy, blocked, timeout, missing image) with redacted messages. Usage is `total_input_tokens` in and `total_output_tokens + total_thought_tokens` out.
- **One provider-neutral image route.** `POST /codex-images` became `POST /images` on the Rei-only listener, taking `{ model: "<provider>/<model>", prompt, references, options }` and answering the image, the options as applied, the options not applied with a reason, and usage. `GET /image/models` lists Codex (`codex/gpt-image-2`, while signed in) and every Gemini image model. The id `codex` is reserved for that. Each call is budgeted and logged as Rei's own.
- **Provider-neutral options.** Aspect ratio, resolution, format, background, quality and count, each applied by the provider that can and reported as not applied otherwise. Codex maps the aspect ratio to the nearest `gpt-image-2` size. Transparent means PNG; transparent JPEG is refused before any call.
- **Rei chooses the model.** Settings → Providers → Images stores an image model, an edit model and defaults. Without a choice Rei uses Codex while it is signed in; edits never fall back to Codex silently. A model that has gone shows as missing and the tool says so.
- **The tool's connector is `images`.** The `codex-images` connector and extension are renamed, with a migration for saved approvals, grants, agent and trigger allowlists, connector settings and tool overrides. Approvals name the provider and bind its host. The Codex credential and the `codex-images` CLI command keep their names: they are the OpenAI sign-in, not the tool.
- **Usage per model.** Image counters carry the model and tokens; old rows become `codex/gpt-image-2`. A safety block is its own failure reason.

## Considered and not done

- **A separate Gemini image provider.** Two copies of one key, and Gemini in two places in Settings.
- **Native Gemini chat** through Pi's `google-generative-ai` API. Worth it only if the compatibility layer causes real problems (tool calls with thought signatures, cached-token counts, grounding).
- **Migrating an existing Gemini custom endpoint automatically.** The owner adds the provider, moves agents and model settings to it, then removes the old endpoint; docs give the steps.
- **Converting WebP on Rei's side.** It would need an image library; Gemini's WebP requests are answered as PNG and reported.
- **Images from other OpenAI-compatible providers.** A later per-model flag calling `/images/generations` and `/images/edits`, once a real provider is confirmed.

## Consequences

- One AI Studio key serves Gemini chat, audio input and images, and appears once in Settings.
- Image options and their results are the same for every provider, so prompts and the tool schema stay stable when the owner switches providers.
- Each Gemini image is billed by Google; Check image is billed too.
