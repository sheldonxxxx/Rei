import type { ImageFailureReason, ImageModel, ImageOptionNotApplied, ImageOptions } from "@rei/protocol";

export const MAX_REFERENCE_BYTES = 20 * 1024 * 1024;
export const MAX_REFERENCES = 5;
export const MAX_PROMPT_LENGTH = 4000;

/** A failed image request whose cause is known, so Usage can count it by reason. */
export class ImageWorkerError extends Error {
  readonly reason: ImageFailureReason;
  constructor(message: string, reason: ImageFailureReason) {
    super(message);
    this.reason = reason;
  }
}

export interface ImageReference {
  type: string;
  bytes: Uint8Array;
}

/** One image request: `model` is `<provider id>/<model id>`. */
export interface ImageJob {
  model: string;
  prompt: string;
  references: ImageReference[];
  options: ImageOptions;
}

export interface ImageResult {
  bytes: Uint8Array<ArrayBuffer>;
  mimeType: string;
  applied: ImageOptions;
  notApplied: ImageOptionNotApplied[];
  usage: { inputTokens: number; outputTokens: number } | null;
}

/** Makes one image per call, with whichever provider the model names (docs/images.md). */
export interface ImageWorker {
  /** The image models the gateway offers now. */
  models(signal?: AbortSignal): Promise<ImageModel[]>;
  generate(job: ImageJob, signal?: AbortSignal): Promise<ImageResult>;
}
