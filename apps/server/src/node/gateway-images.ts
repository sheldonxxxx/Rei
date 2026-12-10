import type { ImageModel, ImageModelsResponse, ImageResponse } from "@rei/protocol";
import { type ImageJob, type ImageResult, type ImageWorker, ImageWorkerError } from "../images/worker.ts";

const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_RESPONSE_BYTES = Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 64 * 1024;

/** Why a gateway image error failed, for Usage. */
function reasonOf(status: number, code: string | undefined): ImageWorkerError["reason"] {
  if (code?.endsWith("sign_in_required")) return "sign_in_required";
  if (code?.endsWith("busy")) return "busy";
  if (code === "image_blocked") return "blocked";
  if (status === 429 || code === "image_rate_limited") return "rate_limited";
  return "error";
}

/** The gateway's image routes: POST /images (one image per call) and GET /image/models. */
export class GatewayImages implements ImageWorker {
  readonly #base: string;
  readonly #token: () => Promise<string | undefined>;
  readonly #fetch: typeof fetch;

  constructor(gatewayUrl: string, token: () => Promise<string | undefined>, fetcher: typeof fetch = fetch) {
    this.#base = gatewayUrl.replace(/\/+$/, "");
    this.#token = token;
    this.#fetch = fetcher;
  }

  async #headers(): Promise<Record<string, string>> {
    const token = await this.#token();
    if (!token) throw new Error("Rei's gateway credential is unavailable.");
    return { authorization: `Bearer ${token}` };
  }

  async models(signal?: AbortSignal): Promise<ImageModel[]> {
    const timeout = AbortSignal.timeout(15_000);
    const res = await this.#fetch(`${this.#base}/image/models`, {
      headers: await this.#headers(),
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!res.ok) throw new Error(`The gateway could not list image models (HTTP ${res.status}).`);
    return ((await res.json()) as ImageModelsResponse).models;
  }

  async generate(job: ImageJob, abort?: AbortSignal): Promise<ImageResult> {
    const timeout = AbortSignal.timeout(330_000);
    const res = await this.#fetch(`${this.#base}/images`, {
      method: "POST",
      signal: abort ? AbortSignal.any([abort, timeout]) : timeout,
      redirect: "error",
      headers: { ...(await this.#headers()), "content-type": "application/json" },
      body: JSON.stringify({
        model: job.model,
        prompt: job.prompt,
        references: job.references.map(({ type, bytes }) => ({
          type,
          base64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64"),
        })),
        options: job.options,
      }),
    });
    if (!res.ok) {
      const result = await res.json().catch(() => undefined);
      const code: string | undefined = result?.error?.code;
      if (code === "unknown_image_model")
        throw new ImageWorkerError(
          "The image model is not set up. Choose one in Settings → Providers → Images.",
          "error",
        );
      throw new ImageWorkerError(
        result?.error?.message ?? `The image request failed (HTTP ${res.status}).`,
        reasonOf(res.status, code),
      );
    }
    let length = 0;
    const chunks: Uint8Array[] = [];
    for await (const chunk of res.body ?? []) {
      length += chunk.length;
      if (length > MAX_RESPONSE_BYTES) throw new Error("The gateway returned too much image data.");
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ImageResponse;
    const bytes = Buffer.from(body.image, "base64");
    if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) throw new Error("The gateway returned an invalid image.");
    return {
      bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) as Uint8Array<ArrayBuffer>,
      mimeType: body.mimeType,
      applied: body.applied ?? {},
      notApplied: body.notApplied ?? [],
      usage: body.usage ? { inputTokens: body.usage.inputTokens, outputTokens: body.usage.outputTokens } : null,
    };
  }
}
