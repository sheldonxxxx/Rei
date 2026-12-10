import { HttpError } from "../core/http.ts";
import {
  codexImageFields,
  decodeImage,
  IMAGE_TIMEOUT_MS,
  type ImageRender,
  MAX_IMAGE_RESPONSE_BYTES,
  readCapped,
} from "../core/images.ts";
import { codexClaims } from "./codex-auth.ts";

const MIME: Record<string, string> = { png: "image/png", jpeg: "image/jpeg", webp: "image/webp" };

/** Codex Images (`gpt-image-2`) through the separate ChatGPT sign-in, one image at a time. */
export function codexImages(access: () => Promise<string>, fetcher: typeof fetch = fetch): ImageRender {
  let busy = false;
  return async ({ prompt, references, options, signal }) => {
    if (busy) throw new HttpError(429, "codex_images_busy", "Codex Images is working on another image.");
    busy = true;
    try {
      const token = await access();
      const account = codexClaims(token)["https://api.openai.com/auth"] as Record<string, unknown> | undefined;
      const headers = new Headers({
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-codex-image-turn-id": crypto.randomUUID(),
        originator: "rei",
        "user-agent": "Rei Codex Images",
      });
      if (typeof account?.chatgpt_account_id === "string")
        headers.set("ChatGPT-Account-ID", account.chatgpt_account_id);
      const residency = account?.chatgpt_data_residency ?? account?.chatgpt_compute_residency;
      if (typeof residency === "string") headers.set("x-openai-internal-codex-residency", residency);
      const route = references.length ? "edits" : "generations";
      const { fields, applied, notApplied } = codexImageFields(options);
      const response = await fetcher(`https://chatgpt.com/backend-api/codex/images/${route}`, {
        method: "POST",
        headers,
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(IMAGE_TIMEOUT_MS)]),
        body: JSON.stringify({
          prompt,
          model: "gpt-image-2",
          n: 1,
          ...fields,
          ...(references.length
            ? { images: references.map(({ type, base64 }) => ({ image_url: `data:${type};base64,${base64}` })) }
            : {}),
        }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new HttpError(
          response.status === 429 ? 429 : 502,
          "codex_image_failed",
          `Codex image request failed (HTTP ${response.status}).`,
        );
      }
      const text = await readCapped(
        response,
        MAX_IMAGE_RESPONSE_BYTES,
        "codex_image_size",
        "Codex returned too much data.",
      );
      const encoded = JSON.parse(text)?.data?.[0]?.b64_json;
      if (typeof encoded !== "string")
        throw new HttpError(502, "codex_image_missing", "Codex did not return an image.");
      const bytes = decodeImage(encoded, "codex_image_size", "Codex returned an invalid image size.");
      return { bytes, mimeType: MIME[fields.output_format ?? "png"] ?? "image/png", applied, notApplied, usage: null };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, "codex_image_failed", "The Codex image request could not be completed.");
    } finally {
      busy = false;
    }
  };
}
