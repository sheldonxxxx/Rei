import { defineExtension, type Extension } from "@earendil-works/pi-durable";
import { arr, int, lit, obj, oneOf, opt, str, union } from "@earendil-works/pi-schema";
import {
  type Attachment,
  IMAGE_ASPECT_RATIOS,
  IMAGE_BACKGROUNDS,
  IMAGE_FORMATS,
  IMAGE_QUALITIES,
  IMAGE_RESOLUTIONS,
  type ImageAspectRatio,
  type ImageBackground,
  type ImageDefaults,
  type ImageFailureReason,
  type ImageFormat,
  type ImageOptionNotApplied,
  type ImageOptions,
  type ImageQuality,
  type ImageResolution,
} from "@rei/protocol";
import type { AttachmentRow, AttachmentService } from "../attachments/service.ts";
import { MODEL_ONLY } from "../pi/callers.ts";
import { POLICY_MEMO, policyTool, type ToolCatalog } from "../pi/policy-ext.ts";
import type { AppStore } from "../store/store.ts";
import { recordImageUsage } from "../usage/images.ts";
import { imageProvider, intendedImageModel, readImageSettings, resolveImageModel } from "./settings.ts";
import {
  type ImageReference,
  type ImageResult,
  type ImageWorker,
  ImageWorkerError,
  MAX_PROMPT_LENGTH,
  MAX_REFERENCE_BYTES,
  MAX_REFERENCES,
} from "./worker.ts";

const TOOL = "image_generate";
const INPUT_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const PNG_HEADER = [137, 80, 78, 71, 13, 10, 26, 10];
const MAX_COUNT = 4;
const decoder = new TextDecoder();

function imageFormat(header: Uint8Array): { ext: string; type: string } {
  if (PNG_HEADER.every((value, index) => header[index] === value)) return { ext: "png", type: "image/png" };
  if (header[0] === 255 && header[1] === 216 && header[2] === 255) return { ext: "jpg", type: "image/jpeg" };
  if (decoder.decode(header.subarray(0, 4)) === "RIFF" && decoder.decode(header.subarray(8, 12)) === "WEBP")
    return { ext: "webp", type: "image/webp" };
  const gif = decoder.decode(header.subarray(0, 6));
  if (gif === "GIF87a" || gif === "GIF89a") return { ext: "gif", type: "image/gif" };
  throw new Error("The image provider returned an unsupported image file.");
}

interface ImageArgs {
  prompt: string;
  name?: string;
  references?: readonly unknown[];
  aspectRatio?: ImageAspectRatio;
  resolution?: ImageResolution;
  format?: ImageFormat;
  background?: ImageBackground;
  quality?: ImageQuality;
  count?: number;
}

/**
 * The options one call sends: the agent's arguments over the Settings defaults. Quality and background `auto` are the
 * providers' own defaults, so they are sent only when asked for. A transparent background means PNG: a JPEG default
 * gives way to PNG, and an explicit JPEG is refused before any call.
 */
export function imageOptions(args: ImageArgs, defaults: ImageDefaults): ImageOptions {
  const merged: ImageOptions = {
    ...defaults,
    ...(args.aspectRatio ? { aspectRatio: args.aspectRatio } : {}),
    ...(args.resolution ? { resolution: args.resolution } : {}),
    ...(args.format ? { format: args.format } : {}),
    ...(args.background ? { background: args.background } : {}),
    ...(args.quality ? { quality: args.quality } : {}),
  };
  if (merged.background === "transparent") {
    if (merged.format === "jpeg") {
      if (args.format === "jpeg") throw new Error("A transparent background needs PNG or WebP.");
      merged.format = "png";
    }
    merged.format ??= "png";
  }
  return merged;
}

/** What the approval and the binding see: the provider the saved settings point this call at. */
function intended(store: AppStore, args: ImageArgs) {
  const settings = readImageSettings(store);
  const model = intendedImageModel(settings, (args.references?.length ?? 0) > 0);
  return { model, ...imageProvider(model) };
}

/**
 * The saved image's file name: the model's short name, or else the prompt's first words, as a slug of letters and
 * digits in any script (so "香港夜景" stays readable). "codex-image" when neither leaves anything.
 */
export function imageFileName(name: string | undefined, prompt: string, ext: string): string {
  const slug = (text: string, words: number, chars: number) =>
    text
      .normalize("NFKC")
      .split(/[^\p{L}\p{M}\p{N}]+/u)
      .filter(Boolean)
      .slice(0, words)
      .join("-")
      .toLowerCase()
      .slice(0, chars)
      .replace(/-+$/, "");
  const base = (name && slug(name, 12, 60)) || slug(prompt, 6, 40) || "image";
  return `${base}.${ext}`;
}

export function createImageExtension(
  treeId: string,
  attachments: AttachmentService,
  catalog: ToolCatalog,
  worker: ImageWorker,
): Extension {
  const store = attachments.store;
  const tool = policyTool(
    catalog,
    {
      actionClass: "send",
      connector: "images",
      operation: "generate",
      // The provider follows Settings, so the call is inspected for it: its host is the destination and binds the
      // approval, and an approval given for one provider never covers another.
      inspect: async (args) => intended(store, args as ImageArgs),
      approvalOnce: {
        reason: (_args, facts) =>
          `${(facts as Awaited<ReturnType<typeof intended>> | undefined)?.name ?? "The image provider"} receives the prompt and the selected reference images`,
        allowStandard: true,
      },
      destination: (_args: ImageArgs, facts?: ReturnType<typeof intended>) => facts?.host ?? null,
      binding: (facts) => (facts as ReturnType<typeof intended> | undefined)?.host,
      summary: (raw, facts) => {
        const args = raw as ImageArgs;
        const provider = (facts as ReturnType<typeof intended> | undefined)?.name ?? "the image provider";
        const count = Math.max(1, Math.min(MAX_COUNT, args.count ?? 1));
        const refs = args.references?.length ?? 0;
        const what = refs
          ? count > 1
            ? `Make ${count} edits of an image`
            : "Edit an image"
          : count > 1
            ? `Generate ${count} images`
            : "Generate an image";
        return `${what} with ${provider}${refs ? ` using ${refs} ${refs === 1 ? "reference image" : "reference images"}` : ""}`;
      },
    },
    {
      name: TOOL,
      callers: MODEL_ONLY,
      replay: "unsafe",
      description:
        "Generate an image from a prompt, or edit an existing image by providing reference images from this chat or exact Library versions. The finished image is saved to the Library automatically (do not call publish_files for it) and also appears as a file card under your reply. The result gives each file's fileId. To show it inside your reply, place it where you want with `![alt](file:<fileId>)`; the alt text is shown as its caption, and images in neighbouring paragraphs sit side by side. Give each image a short descriptive `name` (e.g. hong-kong-night) so the saved files are easy to tell apart. Options (all optional; unset ones use the user's defaults): `aspectRatio`, `resolution` (1K, 2K, 4K), `format` (png, jpeg, webp), `background` (auto, opaque, transparent), `quality` (auto, low, medium, high) and `count` (1-4 images). A transparent background needs PNG or WebP. Not every provider supports every option: the result's `notApplied` lists the ones that were not used and why, so tell the user instead of claiming they were.",
      parameters: obj({
        prompt: str({ minLength: 1, maxLength: MAX_PROMPT_LENGTH }),
        name: opt(str({ maxLength: 80 })),
        references: opt(
          arr(
            union([
              obj({ type: lit("attachment"), attachmentId: str() }),
              obj({ type: lit("library"), fileId: str(), versionId: str() }),
            ]),
            { minItems: 1, maxItems: MAX_REFERENCES },
          ),
        ),
        aspectRatio: opt(oneOf(IMAGE_ASPECT_RATIOS)),
        resolution: opt(oneOf(IMAGE_RESOLUTIONS)),
        format: opt(oneOf(IMAGE_FORMATS)),
        background: opt(oneOf(IMAGE_BACKGROUNDS)),
        quality: opt(oneOf(IMAGE_QUALITIES)),
        count: opt(int({ minimum: 1, maximum: MAX_COUNT })),
      }),
      execute: async (args, api, context) => {
        try {
          const session = store.sessions.sessionByConversation(treeId, String(api.conversationId));
          const run = session && store.runningRun(session.id);
          if (!session || !run) throw new Error("No active chat run is available for this image.");
          const prompt = args.prompt.trim();
          if (!prompt) throw new Error("Describe the image you want to generate or edit.");
          const count = Math.max(1, Math.min(MAX_COUNT, args.count ?? 1));
          const settings = readImageSettings(store);
          const options = imageOptions(args, settings.defaults);
          // Index 0 keeps the key a single image always had, so replays of older calls still match.
          const keyOf = (index: number) => `${session.id}:${api.callId}:image${index ? `:${index}` : ""}`;
          const files: Attachment[] = [];
          const priors = Array.from({ length: count }, (_, index) => attachments.library?.published(keyOf(index)));
          if (priors.every(Boolean)) {
            const done = priors.filter((prior) => prior !== undefined);
            await store.addFileOutputs(session.id, run.id, done);
            return { output: [{ type: "text", text: JSON.stringify({ file: done[0], files: done }) }] };
          }
          const checked = await catalog.revalidate(
            treeId,
            TOOL,
            args,
            await api.memo(POLICY_MEMO, context),
            String(api.taskId),
            String(api.conversationId),
            context,
          );
          const rows: AttachmentRow[] = [];
          let total = 0;
          const libraryOff = store.agents.agentCapabilities(session.agent_id).library === "off";
          for (const ref of args.references ?? []) {
            if (ref.type === "library" && libraryOff)
              throw new Error("File Library access is disabled for this agent.");
            const row =
              ref.type === "attachment"
                ? attachments.accessible(ref.attachmentId, session.id)
                : attachments.row(attachments.library?.resolve(ref).id ?? "");
            if (!row || !INPUT_TYPES.has(row.media_type) || row.size <= 0)
              throw new Error("Each reference must be an available PNG, JPEG, WebP or GIF image.");
            total += row.size;
            if (total > MAX_REFERENCE_BYTES) throw new Error("Reference images can total at most 20 MiB.");
            rows.push(row);
          }
          const references: ImageReference[] = [];
          for (const row of rows) {
            context.abortSignal?.throwIfAborted();
            const bytes = await attachments.bytes(row, MAX_REFERENCE_BYTES);
            const { type } = imageFormat(bytes);
            references.push({ type, bytes });
          }
          const edit = references.length > 0;
          const model = resolveImageModel(settings, edit, await worker.models(context.abortSignal));
          if (!model)
            throw new Error(
              edit
                ? "The image edit model is not set up. Choose one in Settings → Providers → Images."
                : "The image model is not set up. Choose one in Settings → Providers → Images.",
            );
          // The approval named a provider; a model of another provider is a different destination.
          if (imageProvider(model.id).host !== intended(store, args).host)
            throw new Error("The image settings changed since this call was approved. Ask again.");
          context.abortSignal?.throwIfAborted();
          checked.assert();
          let applied: ImageOptions = {};
          let notApplied: ImageOptionNotApplied[] = [];
          for (let index = 0; index < count; index++) {
            const prior = priors[index];
            if (prior) {
              files.push(prior);
              continue;
            }
            const started = Date.now();
            // Usage counters only; a failed counter write must never fail the image. A cancelled request is not counted.
            const record = (failure?: ImageFailureReason, usage?: ImageResult["usage"]) => {
              try {
                recordImageUsage(store.db, Date.now(), {
                  edit,
                  model: model.id,
                  ms: Date.now() - started,
                  ...(usage ? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens } : {}),
                  ...(failure ? { failure } : {}),
                });
              } catch {
                // the counters are best effort
              }
            };
            let result: ImageResult;
            try {
              result = await worker.generate({ model: model.id, prompt, references, options }, context.abortSignal);
            } catch (error) {
              if (!context.abortSignal?.aborted) record(error instanceof ImageWorkerError ? error.reason : "error");
              // Images already made stay saved and listed; the error says how many.
              if (files.length)
                throw new Error(
                  `${error instanceof Error ? error.message : "The image request failed."} ${files.length} of ${count} images were saved first: ${files.map((file) => file.id).join(", ")}.`,
                );
              throw error;
            }
            record(undefined, result.usage);
            ({ applied, notApplied } = result);
            context.abortSignal?.throwIfAborted();
            const { ext, type } = imageFormat(result.bytes);
            const file = await attachments.upload(
              session.id,
              new File([result.bytes], imageFileName(args.name, prompt, ext), { type }),
              undefined,
              store.agents.getAgent(session.agent_id)?.name ?? "Agent",
              keyOf(index),
            );
            await store.addFileOutputs(session.id, run.id, [file]);
            files.push(file);
          }
          return {
            output: [
              {
                type: "text",
                text: JSON.stringify({
                  file: files[0],
                  files,
                  model: model.id,
                  applied,
                  notApplied,
                  status: "saved_to_library",
                  note: `Already saved to the Library; do not call publish_files. To show an image inline, write ![alt](file:<fileId>) in your reply.${notApplied.length ? " Some options were not applied (see notApplied): tell the user." : ""}`,
                }),
              },
            ],
          };
        } catch (error) {
          return {
            isError: true,
            output: [{ type: "text", text: error instanceof Error ? error.message : "The image request failed." }],
          };
        }
      },
    },
  );
  return defineExtension({ name: "images", tools: [tool] });
}
