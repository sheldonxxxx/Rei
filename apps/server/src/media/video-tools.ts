import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { defineExtension, type Extension } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { fitImage } from "@earendil-works/pi-durable/images/fit";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import { arr, int, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { AttachmentRow, AttachmentService } from "../attachments/service.ts";
import { addWorkspaceTaint, type WorkspaceManager } from "../exec/workspaces.ts";
import { formatAudioMarker } from "../pi/audio-input.ts";
import { MODEL_ONLY } from "../pi/callers.ts";
import { policyTool, type ToolCatalog } from "../pi/policy-ext.ts";
import {
  buildExtractAudioArgs,
  buildExtractFramesArgs,
  buildFfprobeArgs,
  EXTRACT_TIMEOUT_MS,
  type ExtractedFrame,
  HARD_MAX_FRAMES,
  MAX_FPS,
  type MediaMetadata,
  type MediaWorker,
  MIN_FPS,
  PROBE_TIMEOUT_MS,
  parseFfprobeJson,
  validateAudioSliceRequest,
  validateFrameRequest,
} from "./types.ts";

const TOOL = "video_read";
const FRAME_LIMITS = { maxWidth: 2000, maxHeight: 2000, maxBytes: Math.floor(4.5 * 1024 * 1024) } as const;

export interface VideoReadArgs {
  attachmentId?: string;
  fileId?: string;
  path?: string;
  action: "metadata" | "read";
  startSeconds?: number;
  endSeconds?: number;
  modalities?: readonly ("frames" | "audio")[];
  frames?: {
    fps?: number;
    crop?: { x: number; y: number; width: number; height: number };
    size?: { width: number; height: number };
    maxFrames?: number;
  };
}

export interface MediaExtensionDeps {
  treeId: string;
  attachments: AttachmentService;
  catalog: ToolCatalog;
  media: MediaWorker;
  workspaces?: WorkspaceManager;
  supportsAudioInput(provider: string, modelId: string): boolean;
  currentModel(sessionId: string): Promise<{ provider: string; modelId: string } | undefined>;
}

async function* singleChunk(bytes: Uint8Array<ArrayBuffer>): AsyncGenerator<Uint8Array> {
  yield bytes;
}

function validateSourceSelector(args: VideoReadArgs): { kind: "attachment" | "file" | "path"; id: string } {
  const sources: { kind: "attachment" | "file" | "path"; id: string }[] = [];
  if (args.attachmentId?.trim()) sources.push({ kind: "attachment", id: args.attachmentId.trim() });
  if (args.fileId?.trim()) sources.push({ kind: "file", id: args.fileId.trim() });
  if (args.path?.trim()) sources.push({ kind: "path", id: args.path.trim() });
  if (sources.length !== 1) {
    throw new Error("Provide exactly one of attachmentId, fileId, or path.");
  }
  return sources[0]!;
}

async function resolveWorkspacePath(
  env: ExecutionEnv,
  rootCwd: string,
  scratchDir: string,
  rawPath: string,
  context: Parameters<ExecutionEnv["canonicalPath"]>[1],
): Promise<string> {
  const absolute = rawPath.startsWith("/") ? rawPath : `${rootCwd.replace(/\/+$/, "")}/${rawPath}`;
  const target = await env.canonicalPath(absolute, context);
  if (!target.ok) throw new Error(`Video path could not be resolved: ${target.error.message}`);
  const roots: string[] = [];
  for (const candidate of [rootCwd, scratchDir]) {
    const res = await env.canonicalPath(candidate, context);
    if (res.ok) roots.push(res.value);
  }
  const inside = roots.some((root) => {
    const prefix = root.endsWith("/") ? root : `${root}/`;
    return target.value === root || target.value.startsWith(prefix);
  });
  if (!inside) throw new Error("Video path must stay inside the workspace.");
  return target.value;
}

async function execInEnv(
  env: ExecutionEnv,
  command: readonly string[],
  timeoutMs: number,
  context: Parameters<ExecutionEnv["exec"]>[2],
): Promise<{ stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const result = await env.exec(
    command,
    {
      timeout: timeoutMs / 1000,
      onOutput: (text, _ctx, info) => {
        if (info.stream === "stdout") stdout += text;
        else stderr += text;
      },
    },
    context,
  );
  if (!result.ok) throw new Error(`Sandbox media command failed: ${result.error.message}`);
  if (result.value.exitCode !== 0) {
    const detail = stderr.trim() || `exit code ${result.value.exitCode}`;
    throw new Error(`${command[0]} failed in sandbox: ${detail}`);
  }
  return { stdout, stderr };
}

export function createMediaExtension(deps: MediaExtensionDeps): Extension {
  const { treeId, attachments, catalog, media, workspaces, supportsAudioInput, currentModel } = deps;
  const store = attachments.store;
  let imageProcessor: ReturnType<typeof createNodePiImages> | undefined;
  const getImageProcessor = () => {
    imageProcessor ??= createNodePiImages();
    return imageProcessor;
  };

  const tool = policyTool(
    catalog,
    {
      actionClass: "read_internal",
      connector: "media",
      operation: "read",
      taint: (args) => ((args as { fileId?: unknown }).fileId ? ["private"] : []),
      summary: (raw) => {
        const args = raw as VideoReadArgs;
        return args.action === "metadata"
          ? "Inspect video or audio metadata"
          : `Read video/audio slice (${args.startSeconds ?? 0}s–${args.endSeconds ?? 0}s)`;
      },
    },
    {
      name: TOOL,
      callers: MODEL_ONLY,
      replay: "safe",
      description:
        'Inspect a video (or long audio file) progressively without loading the whole file. Pass exactly one of `attachmentId` (chat attachment), `fileId` (Library file), or `path` (sandbox file when Sandbox is enabled). Always call `action: "metadata"` first to learn duration, dimensions, source fps, and `hasAudio`. Then call `action: "read"` with `startSeconds` and `endSeconds`: start with a coarse `frames` scan (e.g. low fps across key sections), then zoom into narrow windows at higher fps, optional `crop` (`{x,y,width,height}`), optional `size`, or `modalities: ["audio"]` / `["frames", "audio"]`. Max 24 frames per call (`fps` 0.1–8), max 120s audio per slice.',
      parameters: obj({
        attachmentId: opt(str({ minLength: 1 })),
        fileId: opt(str({ minLength: 1 })),
        path: opt(str({ minLength: 1 })),
        action: oneOf(["metadata", "read"]),
        startSeconds: opt(num({ minimum: 0 })),
        endSeconds: opt(num({ minimum: 0 })),
        modalities: opt(arr(oneOf(["frames", "audio"]), { minItems: 1, maxItems: 2 })),
        frames: opt(
          obj({
            fps: opt(num({ minimum: MIN_FPS, maximum: MAX_FPS })),
            crop: opt(
              obj({
                x: num({ minimum: 0 }),
                y: num({ minimum: 0 }),
                width: num({ minimum: 1 }),
                height: num({ minimum: 1 }),
              }),
            ),
            size: opt(obj({ width: int({ minimum: 1 }), height: int({ minimum: 1 }) })),
            maxFrames: opt(int({ minimum: 1, maximum: HARD_MAX_FRAMES })),
          }),
        ),
      }),
      execute: async (rawArgs, api, context) => {
        try {
          const args = rawArgs as VideoReadArgs;
          const session = store.sessions.sessionByConversation(treeId, String(api.conversationId));
          if (!session) throw new Error("No active chat session is available for video_read.");

          const source = validateSourceSelector(args);
          const caps = store.agents.agentCapabilities(session.agent_id);

          let row: AttachmentRow | undefined;
          let sandboxPath: { env: ExecutionEnv; filePath: string; scratchDir: string } | undefined;

          if (source.kind === "attachment") {
            row = attachments.accessible(source.id, session.id);
            if (!row) throw new Error("That attachment is not available in this chat.");
          } else if (source.kind === "file") {
            if (caps.library === "off") throw new Error("File Library access is disabled for this agent.");
            if (!attachments.library) throw new Error("The File Library is unavailable.");
            const file = attachments.library.file(attachments.library.row(source.id, false));
            const resolved = attachments.library.resolve({ fileId: file.id, versionId: file.current.versionId });
            attachments.library.link(session.id, [resolved]);
            row = attachments.row(resolved.id);
            if (!row) throw new Error("That Library file is unavailable.");
          } else {
            if (!caps.sandbox) throw new Error("Reading workspace paths requires Sandbox to be enabled.");
            if (!workspaces?.available(treeId)) throw new Error("The sandbox workspace is unavailable.");
            const backend = workspaces.forTree(treeId);
            await backend.ready(treeId);
            const env = backend.env(treeId);
            const scratchDir = await backend.scratch(treeId);
            const filePath = await resolveWorkspacePath(env, backend.cwd(treeId), scratchDir, source.id, context);
            sandboxPath = { env, filePath, scratchDir };
            addWorkspaceTaint(store, treeId, backend.kind, session.id);
          }

          const probe = async (): Promise<MediaMetadata> => {
            if (row) return media.probeAttachment(attachments, row);
            const sp = sandboxPath!;
            const { stdout } = await execInEnv(
              sp.env,
              ["ffprobe", ...buildFfprobeArgs(sp.filePath)],
              PROBE_TIMEOUT_MS,
              context,
            );
            const info = await sp.env.fileInfo(sp.filePath, context);
            return parseFfprobeJson(stdout, info.ok ? info.value.size : 0);
          };

          const meta = await probe();
          if (args.action === "metadata") {
            return {
              output: [
                {
                  type: "text",
                  text: JSON.stringify(
                    {
                      ...meta,
                      guidance:
                        "Use action='read' with startSeconds and endSeconds. Scan long videos at low fps (e.g. 0.25-1 fps) first, then inspect narrow windows at higher fps, with crop/size, or with modalities=['audio'].",
                    },
                    null,
                    2,
                  ),
                },
              ],
            };
          }

          if (args.startSeconds === undefined || args.endSeconds === undefined) {
            throw new Error("startSeconds and endSeconds are required when action is 'read'.");
          }
          const modalities = new Set(args.modalities?.length ? args.modalities : ["frames"]);
          const wantFrames = modalities.has("frames");
          const wantAudio = modalities.has("audio");

          let frames: ExtractedFrame[] = [];
          let effectiveFps: number | undefined;
          let audioNote = "";

          if (wantFrames) {
            if (!meta.hasVideo) throw new Error("This file has no video stream; pass modalities: ['audio'] instead.");
            const frameOpts = {
              startSeconds: args.startSeconds,
              endSeconds: args.endSeconds,
              ...(args.frames?.fps !== undefined ? { fps: args.frames.fps } : {}),
              ...(args.frames?.crop ? { crop: args.frames.crop } : {}),
              ...(args.frames?.size ? { size: args.frames.size } : {}),
              ...(args.frames?.maxFrames !== undefined ? { maxFrames: args.frames.maxFrames } : {}),
            };
            if (row) {
              const extracted = await media.extractFramesFromAttachment(attachments, row, frameOpts);
              frames = extracted.frames;
              effectiveFps = extracted.effectiveFps;
            } else {
              const sp = sandboxPath!;
              const req = validateFrameRequest(frameOpts);
              const tmp = await sp.env.createTempDir("rei-video-", context);
              if (!tmp.ok) throw new Error(`Could not create sandbox temp dir: ${tmp.error.message}`);
              try {
                await execInEnv(
                  sp.env,
                  ["ffmpeg", ...buildExtractFramesArgs(sp.filePath, req, `${tmp.value}/frame-%04d.jpg`)],
                  EXTRACT_TIMEOUT_MS,
                  context,
                );
                const listed = await sp.env.listDir(tmp.value, context);
                if (!listed.ok) throw new Error(`Could not read extracted frames: ${listed.error.message}`);
                const names = listed.value
                  .filter((entry) => entry.kind === "file" && entry.name.endsWith(".jpg"))
                  .map((entry) => entry.name)
                  .sort();
                const processor = await getImageProcessor();
                for (let i = 0; i < names.length; i++) {
                  const bin = await sp.env.readBinaryFile(`${tmp.value}/${names[i]!}`, context);
                  if (!bin.ok) continue;
                  const fitted = await fitImage(bin.value, "image/jpeg", FRAME_LIMITS, processor);
                  if (fitted.kind === "fitted") {
                    frames.push({
                      timestampSeconds: Number((req.startSeconds + i / req.fps).toFixed(3)),
                      image: fitted.image,
                    });
                  }
                }
                effectiveFps = req.fps;
              } finally {
                await sp.env.remove(tmp.value, { recursive: true, force: true }, context).catch(() => {});
              }
            }
          }

          if (wantAudio) {
            if (!meta.hasAudio) {
              audioNote = "Audio requested, but this file has no audio stream.";
            } else {
              const model = await currentModel(session.id);
              const canHear = model ? supportsAudioInput(model.provider, model.modelId) : false;
              if (!canHear) {
                audioNote =
                  "Audio was omitted because the active chat model does not have audio input enabled in Settings → Models → Audio input.";
              } else {
                const sliceOpts = { startSeconds: args.startSeconds, endSeconds: args.endSeconds };
                let sliceBytes: Uint8Array<ArrayBuffer>;
                let sliceDuration: number;
                if (row) {
                  const slice = await media.extractAudioFromAttachment(attachments, row, sliceOpts);
                  sliceBytes = slice.bytes;
                  sliceDuration = slice.durationSeconds;
                } else {
                  const sp = sandboxPath!;
                  const req = validateAudioSliceRequest(sliceOpts);
                  const tmp = await sp.env.createTempDir("rei-audio-", context);
                  if (!tmp.ok) throw new Error(`Could not create sandbox temp dir: ${tmp.error.message}`);
                  try {
                    const outPath = `${tmp.value}/slice.mp3`;
                    await execInEnv(
                      sp.env,
                      ["ffmpeg", ...buildExtractAudioArgs(sp.filePath, req.startSeconds, req.durationSeconds, outPath)],
                      EXTRACT_TIMEOUT_MS,
                      context,
                    );
                    const bin = await sp.env.readBinaryFile(outPath, context);
                    if (!bin.ok) throw new Error(`Could not read extracted audio: ${bin.error.message}`);
                    sliceBytes = new Uint8Array(bin.value.byteLength);
                    sliceBytes.set(bin.value);
                    sliceDuration = req.durationSeconds;
                  } finally {
                    await sp.env.remove(tmp.value, { recursive: true, force: true }, context).catch(() => {});
                  }
                }
                const saved = await attachments.upload(
                  session.id,
                  { name: "video-slice.mp3", type: "audio/mpeg", chunks: singleChunk(sliceBytes) },
                  undefined,
                  "Rei",
                  undefined,
                  false,
                );
                attachments.recordRef(session.id, saved.id);
                const marker = formatAudioMarker({
                  id: saved.id,
                  mediaType: "audio/mpeg",
                  bytes: saved.size,
                  durationSeconds: sliceDuration,
                });
                audioNote = `Audio slice [${args.startSeconds.toFixed(2)}s–${args.endSeconds.toFixed(2)}s]: ${marker}`;
              }
            }
          }

          const lines: string[] = [
            `Inspected window [${args.startSeconds.toFixed(2)}s–${args.endSeconds.toFixed(2)}s] (total duration ${meta.durationSeconds.toFixed(2)}s).`,
          ];
          if (wantFrames) {
            lines.push(
              frames.length
                ? `Extracted ${frames.length} frame(s) at ${effectiveFps} fps: ${frames.map((f, i) => `Frame ${i + 1} at ${f.timestampSeconds.toFixed(2)}s`).join(", ")}.`
                : "No frames fell inside the requested window.",
            );
          }
          if (audioNote) lines.push(audioNote);

          const output: (TextContent | ImageContent)[] = [
            { type: "text", text: lines.join("\n") },
            ...frames.map((f) => f.image),
          ];
          return { output };
        } catch (error) {
          return {
            isError: true,
            output: [{ type: "text", text: error instanceof Error ? error.message : "video_read failed." }],
          };
        }
      },
    },
  );

  return defineExtension({ name: "media", tools: [tool] });
}
