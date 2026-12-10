# Images

Agents make and edit images with the built-in `image_generate` tool. Two image providers serve it, both through the gateway's Rei-only `POST /images` route ([ADR 0030](adr/0030-gemini-is-a-provider.md)):

- **OpenAI (Codex Images):** `gpt-image-2` through a separate ChatGPT sign-in. The gateway calls the Codex Images endpoints on `chatgpt.com` and refreshes that credential on demand. It counts toward your Codex limits. The regular OpenAI connection keeps serving chat and search.
- **Gemini:** the image models of a [Gemini provider](installation.md#connect-gemini), through Google's Interactions API on `generativelanguage.googleapis.com`. The same AI Studio key also serves the provider's chat models. Google bills each image.

Outside callers cannot reach the image routes; they are for Rei only.

## Set up

Open **Settings → Providers → Images**. The tab lists the image providers, then the models and defaults Rei uses.

### OpenAI

Choose **Sign in to Codex Images**, then enter the code shown on the OpenAI device page that opens. Rei finishes sign-in once you approve it. Device-code login must be allowed for your ChatGPT account (ChatGPT → Settings → Security). **Sign out** removes the saved credential.

To sign in from a terminal instead, run the gateway CLI from the Rei checkout and follow its device-code prompt:

```sh
docker compose --env-file containers/.env --env-file containers/.secrets/secrets.env \
  -f containers/compose.dodai.yaml exec gateway node src/cli.ts codex-images login
```

`codex-images logout` removes the credential and `codex-images status` says whether one is saved. If you previously used the optional image worker, remove `codex-images` from `COMPOSE_PROFILES` and, if its container is still present, stop and remove it (default name `rei-codex-images-1`).

### Gemini

Add a Gemini provider under **Settings → Providers → Chat** ([how](installation.md#connect-gemini)). A scan puts its image models (the IDs with `image` or `banana` in them) in **Image models**; you can add or remove IDs by hand. The Images tab lists each Gemini provider's image models with a link to its editor.

**Check image** makes one real 1K image with that model and shows it, or the provider's error. It is billed like any other image. The error is redacted, and an authentication error never shows the provider's response body.

### Models and defaults

- **Image model** makes new images. Any model the gateway offers can be chosen. If none is chosen, Rei uses Codex while it is signed in.
- **Edit model** changes images from reference files. Only models that take references are offered. If none is chosen, the image model is used when it can edit. Rei never falls back to Codex for edits by itself; choose it here if you want it.
- **Defaults** for aspect ratio, resolution, format and background. Quality is automatic and one image is made unless the agent asks for more.

A saved model that the gateway no longer offers (its provider was removed, or the ID was taken off the list) shows as missing, and the tool says "The image model is not set up" until you choose another.

## Use

Ask the agent for an image, or attach an image and ask for an edit. You can also name a saved Library image. Edits accept up to five PNG, JPEG, WebP or GIF references totalling at most 20 MiB. The tool runs automatically in Standard and YOLO; Strict asks for one-time approval, which names the provider (OpenAI or Gemini) and its host. Each finished image appears in the reply and is saved to the Library.

## Options

The tool takes the same options whichever provider serves the call. Unset options take the defaults from Settings.

| Option        | Values                                                                   | Codex (`gpt-image-2`)                                                 | Gemini                                    |
| ------------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------- | ----------------------------------------- |
| `aspectRatio` | `1:1`, `2:3`, `3:2`, `3:4`, `4:3`, `4:5`, `5:4`, `9:16`, `16:9`, `21:9` | The nearest of 1024×1024, 1536×1024 and 1024×1536                     | As asked                                  |
| `resolution`  | `1K`, `2K`, `4K`                                                         | Not applied: the size follows the aspect ratio                        | As asked                                  |
| `format`      | `png`, `jpeg`, `webp`                                                    | As asked                                                              | PNG or JPEG; WebP is not applied (PNG)    |
| `background`  | `auto`, `opaque`, `transparent`                                          | As asked                                                              | As asked                                  |
| `quality`     | `auto`, `low`, `medium`, `high`                                          | As asked                                                              | Not applied: Gemini has no quality option |
| `count`       | 1 to 4                                                                   | One call per image                                                    | One call per image                        |

The tool's result says which options were applied and lists each one that was not, with the reason, so the agent can tell you. A `count` above one saves each image as its own Library file.

### Transparency

A transparent background means PNG. With no format given, Rei asks for PNG. Asking for transparent JPEG is refused before any call: "A transparent background needs PNG or WebP."

## Usage

**Settings → Usage** has an **Images** section: requests, how many succeeded or failed, generated and edited counts, average time, failures by reason (rate limited, provider busy, sign-in or key needed, blocked by the provider's safety filter, other), and a table per model with requests, outcomes, average time and tokens. Gemini reports input and output tokens, with thinking counted as output; Codex reports none, so its token cells are empty. Rei keeps daily counters only, never prompts or images. Counts from before the Gemini provider are kept under `codex/gpt-image-2`.

The gateway also writes each image call to its call log as Rei's own, with the model and any usage, and counts it against Rei's budget for that provider.
