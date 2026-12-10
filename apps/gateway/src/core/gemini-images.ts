// Gemini images through Google's Interactions API (docs/adr/0030). Always `store: false`; the API revision is pinned.

import { HttpError } from "./http.ts";
import {
  decodeImage,
  geminiResponseFormat,
  IMAGE_TIMEOUT_MS,
  type ImageRender,
  MAX_IMAGE_RESPONSE_BYTES,
  readCapped,
} from "./images.ts";

/** Pinned so a later revision cannot change behaviour silently. */
export const GEMINI_API_REVISION = "2026-05-20";
/** Waits before the second and third attempt after a 503 ("high demand"). */
const OVERLOAD_RETRIES_MS = [5_000, 10_000];
const ERROR_TEXT_MAX = 64 * 1024;

export interface GeminiImageDeps {
  /** The connection's base URL, `https://generativelanguage.googleapis.com/v1beta` unless changed for tests. */
  baseUrl: string;
  key: string;
  fetch: typeof fetch;
  redact: (text: string) => string;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  timeoutMs?: number;
}

const sleepFor = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });

/** Printable, single-line and short: provider text ends up in tool results and Settings. */
const tidy = (text: string, max: number): string =>
  text
    .replace(/[^\x20-\x7e -￿]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

function googleError(text: string): { message: string; status: string } {
  try {
    const error = (JSON.parse(text) as { error?: { message?: unknown; status?: unknown } }).error;
    return {
      message: typeof error?.message === "string" ? error.message : "",
      status: typeof error?.status === "string" ? error.status : "",
    };
  } catch {
    return { message: "", status: "" };
  }
}

const SAFETY = /safety|blocked|block_reason|prohibited|responsible ai/i;

interface InteractionContent {
  type?: unknown;
  data?: unknown;
  mime_type?: unknown;
  text?: unknown;
}

/** One image per call: Interactions with `response_format: { type: "image", ... }`. */
export function geminiImages(deps: GeminiImageDeps): ImageRender {
  const sleep = deps.sleep ?? sleepFor;
  return async ({ model, prompt, references, options, signal }) => {
    const { format, applied, notApplied } = geminiResponseFormat(options);
    const body = JSON.stringify({
      model,
      store: false,
      input: [
        { type: "text", text: prompt },
        ...references.map((reference) => ({ type: "image", mime_type: reference.type, data: reference.base64 })),
      ],
      response_format: format,
    });
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(deps.timeoutMs ?? IMAGE_TIMEOUT_MS)]);
    const url = `${deps.baseUrl.replace(/\/+$/, "")}/interactions`;
    let response: Response | undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        response = await deps.fetch(url, {
          method: "POST",
          headers: {
            "x-goog-api-key": deps.key,
            "content-type": "application/json",
            "Api-Revision": GEMINI_API_REVISION,
          },
          body,
          redirect: "error",
          signal: deadline,
        });
      } catch (cause) {
        if (signal.aborted) throw new HttpError(499, "client_aborted", "The image request was cancelled.");
        if (deadline.aborted) throw new HttpError(504, "image_timeout", "Gemini did not return an image in time.");
        throw new HttpError(502, "image_failed", "Could not reach Gemini.", { cause });
      }
      if (response.status !== 503) break;
      await response.body?.cancel().catch(() => {});
      const wait = OVERLOAD_RETRIES_MS[attempt];
      if (wait === undefined)
        throw new HttpError(503, "image_busy", "Gemini is under high demand; try again in a minute.");
      try {
        await sleep(wait, deadline);
      } catch {
        if (signal.aborted) throw new HttpError(499, "client_aborted", "The image request was cancelled.");
        throw new HttpError(504, "image_timeout", "Gemini did not return an image in time.");
      }
    }
    if (!response.ok) {
      const text = await readCapped(response, ERROR_TEXT_MAX, "image_failed", "Gemini returned too much data.").catch(
        () => "",
      );
      const { message, status } = googleError(text);
      if (response.status === 401 || response.status === 403)
        throw new HttpError(401, "image_sign_in_required", "The Gemini API key is missing or was rejected.");
      if (response.status === 429 || status === "RESOURCE_EXHAUSTED")
        throw new HttpError(429, "image_rate_limited", "Gemini's rate limit or quota was reached.");
      const detail = message ? `: ${deps.redact(tidy(message, 300))}` : ".";
      if (response.status === 400 && SAFETY.test(message))
        throw new HttpError(422, "image_blocked", `Gemini refused the request${detail}`);
      throw new HttpError(502, "image_failed", `Gemini returned HTTP ${response.status}${detail}`);
    }
    let text: string;
    try {
      text = await readCapped(response, MAX_IMAGE_RESPONSE_BYTES, "image_size", "Gemini returned too much data.");
    } catch (cause) {
      if (cause instanceof HttpError) throw cause;
      if (signal.aborted) throw new HttpError(499, "client_aborted", "The image request was cancelled.");
      if (deadline.aborted) throw new HttpError(504, "image_timeout", "Gemini did not return an image in time.");
      throw new HttpError(502, "image_failed", "Gemini's response was interrupted.");
    }
    let result: {
      status?: unknown;
      steps?: { type?: unknown; content?: InteractionContent[] }[];
      usage?: Record<string, unknown>;
    };
    try {
      result = JSON.parse(text);
    } catch {
      throw new HttpError(502, "image_failed", "Gemini returned a response that is not JSON.");
    }
    if (result.status === "failed") {
      if (SAFETY.test(text))
        throw new HttpError(422, "image_blocked", "Gemini refused the request for safety reasons.");
      throw new HttpError(502, "image_failed", "Gemini could not make the image.");
    }
    const output = result.steps?.find((step) => step?.type === "model_output");
    const content = Array.isArray(output?.content) ? output.content : [];
    const image = content.find((part) => part?.type === "image" && typeof part.data === "string");
    const usage = numbers(result.usage);
    if (!image) {
      const said = content.find((part) => part?.type === "text" && typeof part.text === "string")?.text;
      const reason = typeof said === "string" && said.trim() ? `: ${deps.redact(tidy(said, 200))}` : ".";
      throw new HttpError(502, "image_missing", `Gemini did not return an image${reason}`);
    }
    const bytes = decodeImage(image.data as string, "image_size", "Gemini returned an invalid image.");
    const mimeType = typeof image.mime_type === "string" ? image.mime_type : "image/png";
    return { bytes, mimeType, applied, notApplied, usage };
  };
}

/** Interactions usage as call-log usage: thought tokens are billed as output. */
function numbers(usage: Record<string, unknown> | undefined) {
  if (!usage || typeof usage !== "object") return null;
  const n = (key: string) => {
    const value = usage[key];
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
  };
  return {
    inputTokens: n("total_input_tokens"),
    outputTokens: n("total_output_tokens") + n("total_thought_tokens"),
    cachedInputTokens: n("total_cached_tokens"),
  };
}
