// POST /images (docs/images.md, docs/adr/0030): one provider-neutral request shape for every image provider. This
// module validates the request and maps the neutral options onto each provider's own fields, reporting the options a
// provider cannot apply. Web APIs only, so it also runs in a Worker.
import {
  IMAGE_ASPECT_RATIOS,
  IMAGE_BACKGROUNDS,
  IMAGE_FORMATS,
  IMAGE_QUALITIES,
  IMAGE_RESOLUTIONS,
  type ImageAspectRatio,
  type ImageOptionNotApplied,
  type ImageOptions,
} from "@rei/protocol";
import { HttpError } from "./http.ts";

const MAX_REFERENCES = 5;
const MAX_REFERENCE_BYTES = 20 * 1024 * 1024;
const MAX_PROMPT = 4000;
export const MAX_IMAGE_REQUEST_BYTES = Math.ceil(MAX_REFERENCE_BYTES / 3) * 4 + 64 * 1024;
/** The largest image a provider may return, and the most response text read to find it. */
export const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
export const MAX_IMAGE_RESPONSE_BYTES = Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 64 * 1024;
/** The longest one image call may take, retries included. */
export const IMAGE_TIMEOUT_MS = 300_000;

export interface ImageReference {
  type: string;
  base64: string;
}

/** A validated POST /images body. `provider` and `model` are the two halves of `<provider id>/<model id>`. */
export interface ParsedImageRequest {
  provider: string;
  model: string;
  prompt: string;
  references: ImageReference[];
  options: ImageOptions;
}

export interface ImageRenderInput {
  model: string;
  prompt: string;
  references: ImageReference[];
  options: ImageOptions;
  signal: AbortSignal;
}
export interface ImageRenderResult {
  bytes: Uint8Array;
  mimeType: string;
  applied: ImageOptions;
  notApplied: ImageOptionNotApplied[];
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number } | null;
}
/** One provider's image call. Throws HttpError with a stable code on failure. */
export type ImageRender = (input: ImageRenderInput) => Promise<ImageRenderResult>;

const bad = (message: string) => new HttpError(400, "bad_image_request", message);

function pick<T extends string>(value: unknown, allowed: readonly T[], name: string): T | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !allowed.includes(value as T)) throw bad(`Choose a valid ${name}.`);
  return value as T;
}

/** The options of a request, checked. A transparent background means PNG unless WebP was asked for; JPEG is refused. */
export function parseImageOptions(raw: unknown): ImageOptions {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw bad("Image options must be an object.");
  const input = raw as Record<string, unknown>;
  for (const key of Object.keys(input))
    if (!["aspectRatio", "resolution", "format", "background", "quality"].includes(key))
      throw bad(`Image options have no field named ${key.slice(0, 40)}.`);
  const aspectRatio = pick(input.aspectRatio, IMAGE_ASPECT_RATIOS, "aspect ratio");
  const resolution = pick(input.resolution, IMAGE_RESOLUTIONS, "resolution");
  let format = pick(input.format, IMAGE_FORMATS, "format");
  const background = pick(input.background, IMAGE_BACKGROUNDS, "background");
  const quality = pick(input.quality, IMAGE_QUALITIES, "quality");
  if (background === "transparent") {
    if (format === "jpeg") throw bad("A transparent background needs PNG or WebP.");
    format ??= "png";
  }
  return {
    ...(aspectRatio ? { aspectRatio } : {}),
    ...(resolution ? { resolution } : {}),
    ...(format ? { format } : {}),
    ...(background ? { background } : {}),
    ...(quality ? { quality } : {}),
  };
}

export function parseImageRequest(body: Record<string, unknown>): ParsedImageRequest {
  const { model, prompt, references = [], options } = body;
  const slash = typeof model === "string" ? model.indexOf("/") : -1;
  if (typeof model !== "string" || slash <= 0 || slash === model.length - 1 || model.length > 200)
    throw bad("Name the image model as <provider>/<model>.");
  if (typeof prompt !== "string" || !prompt.trim() || prompt.length > MAX_PROMPT)
    throw bad("Provide an image prompt of up to 4000 characters.");
  if (!Array.isArray(references) || references.length > MAX_REFERENCES)
    throw bad("Provide up to five reference images.");
  let total = 0;
  const refs = references.map((reference: unknown): ImageReference => {
    const entry = reference as { type?: unknown; base64?: unknown } | null;
    if (
      !entry ||
      typeof entry.type !== "string" ||
      !/^image\/(png|jpeg|webp|gif)$/.test(entry.type) ||
      typeof entry.base64 !== "string" ||
      !entry.base64 ||
      entry.base64.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(entry.base64)
    )
      throw bad("Provide PNG, JPEG, WebP or GIF reference images.");
    total += entry.base64.length * 0.75 - (entry.base64.endsWith("==") ? 2 : entry.base64.endsWith("=") ? 1 : 0);
    if (total > MAX_REFERENCE_BYTES) throw bad("Reference images can total at most 20 MiB.");
    return { type: entry.type, base64: entry.base64 };
  });
  return {
    provider: model.slice(0, slash),
    model: model.slice(slash + 1),
    prompt: prompt.trim(),
    references: refs,
    options: parseImageOptions(options),
  };
}

// ---- Codex (gpt-image-2) ---------------------------------------------------------------------------------------------

/** The sizes gpt-image-2 accepts on the Codex Images endpoint, with their ratios. */
const CODEX_SIZES = [
  { size: "1024x1024", ratio: "1:1" },
  { size: "1536x1024", ratio: "3:2" },
  { size: "1024x1536", ratio: "2:3" },
] as const satisfies readonly { size: string; ratio: ImageAspectRatio }[];

const ratioValue = (ratio: string): number => {
  const [w, h] = ratio.split(":").map(Number);
  return (w ?? 1) / (h ?? 1);
};

/** The Codex request fields for these options. Unset options keep today's request (1024x1024, opaque, auto). */
export function codexImageFields(options: ImageOptions): {
  fields: Record<string, string>;
  applied: ImageOptions;
  notApplied: ImageOptionNotApplied[];
} {
  const notApplied: ImageOptionNotApplied[] = [];
  const applied: ImageOptions = {};
  let size: (typeof CODEX_SIZES)[number] = CODEX_SIZES[0];
  if (options.aspectRatio) {
    const wanted = Math.log(ratioValue(options.aspectRatio));
    size = CODEX_SIZES.reduce((best, entry) =>
      Math.abs(Math.log(ratioValue(entry.ratio)) - wanted) < Math.abs(Math.log(ratioValue(best.ratio)) - wanted)
        ? entry
        : best,
    );
    applied.aspectRatio = size.ratio;
    if (size.ratio !== options.aspectRatio)
      notApplied.push({
        option: "aspectRatio",
        reason: `OpenAI has no ${options.aspectRatio} size; it used the nearest, ${size.size} (${size.ratio}).`,
      });
  }
  if (options.resolution)
    notApplied.push({
      option: "resolution",
      reason: "OpenAI's image sizes are fixed; the resolution was not changed.",
    });
  const background = options.background ?? "opaque";
  const quality = options.quality ?? "auto";
  if (options.background) applied.background = options.background;
  if (options.quality) applied.quality = options.quality;
  if (options.format) applied.format = options.format;
  return {
    fields: {
      size: size.size,
      quality,
      background,
      ...(options.format ? { output_format: options.format } : {}),
    },
    applied,
    notApplied,
  };
}

// ---- Gemini (Interactions API) ---------------------------------------------------------------------------------------

/** The Interactions `response_format` for these options: only the fields the request set, plus what is not applied. */
export function geminiResponseFormat(options: ImageOptions): {
  format: Record<string, string>;
  applied: ImageOptions;
  notApplied: ImageOptionNotApplied[];
} {
  const format: Record<string, string> = { type: "image" };
  const applied: ImageOptions = {};
  const notApplied: ImageOptionNotApplied[] = [];
  if (options.aspectRatio) {
    format.aspect_ratio = options.aspectRatio;
    applied.aspectRatio = options.aspectRatio;
  }
  if (options.resolution) {
    format.image_size = options.resolution;
    applied.resolution = options.resolution;
  }
  if (options.format === "png" || options.format === "jpeg") {
    format.mime_type = `image/${options.format}`;
    applied.format = options.format;
  } else if (options.format === "webp") {
    format.mime_type = "image/png";
    applied.format = "png";
    notApplied.push({ option: "format", reason: "Gemini returns PNG or JPEG, not WebP; the image is a PNG." });
  }
  if (options.background === "transparent" || options.background === "opaque") {
    format.background = options.background;
    applied.background = options.background;
  } else if (options.background === "auto") {
    applied.background = "auto";
  }
  if (options.quality) notApplied.push({ option: "quality", reason: "Gemini has no quality setting." });
  return { format, applied, notApplied };
}

/** The body as text, cut off (and refused) past `max` bytes. */
export async function readCapped(response: Response, max: number, code: string, message: string): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > max) throw new HttpError(502, code, message);
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return text + decoder.decode();
}

/** Decodes a provider's base64 image, refusing an empty or oversized one. */
export function decodeImage(encoded: string, code: string, message: string): Uint8Array {
  let binary: string;
  try {
    binary = atob(encoded);
  } catch {
    throw new HttpError(502, code, message);
  }
  if (!binary.length || binary.length > MAX_IMAGE_BYTES) throw new HttpError(502, code, message);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

export function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
