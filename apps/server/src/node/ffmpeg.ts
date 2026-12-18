import { execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fitImage } from "@earendil-works/pi-durable/images/fit";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import type { AttachmentRow, AttachmentService } from "../attachments/service.ts";
import {
  buildExtractAudioArgs,
  buildExtractFramesArgs,
  buildFfprobeArgs,
  buildTranscodeArgs,
  DEFAULT_MEDIA_SPOOL_MAX_BYTES,
  EXTRACT_TIMEOUT_MS,
  type ExtractAudioSliceOptions,
  type ExtractedAudioSlice,
  type ExtractedFrame,
  type ExtractFramesOptions,
  MediaBinaryMissingError,
  type MediaMetadata,
  type MediaWorker,
  PROBE_TIMEOUT_MS,
  parseFfprobeJson,
  validateAudioSliceRequest,
  validateFrameRequest,
} from "../media/types.ts";

const FRAME_LIMITS = { maxWidth: 2000, maxHeight: 2000, maxBytes: Math.floor(4.5 * 1024 * 1024) } as const;
const MAX_EXEC_OUTPUT = 8 * 1024 * 1024;

export interface NodeMediaWorkerOptions {
  spoolDir?: string;
  maxSpoolBytes?: number;
  ffmpegBin?: string;
  ffprobeBin?: string;
}

interface SpoolEntry {
  path: string;
  bytes: number;
}

function runBinary(bin: string, args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: MAX_EXEC_OUTPUT }, (error, stdout, stderr) => {
      if (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          reject(new MediaBinaryMissingError(bin));
          return;
        }
        const detail = stderr?.trim() || error.message;
        reject(new Error(`${bin} failed: ${detail}`));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function safeKey(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_");
}

/**
 * Node-side ffmpeg/ffprobe runner with a bounded disk LRU spool for attachment/library streams so large media files
 * never buffer into Node RAM and consecutive metadata/read calls reuse the spooled file.
 */
export class NodeMediaWorker implements MediaWorker {
  readonly #spoolDir: string;
  readonly #maxSpoolBytes: number;
  readonly #ffmpegBin: string;
  readonly #ffprobeBin: string;
  readonly #spool = new Map<string, SpoolEntry>();
  readonly #inflightSpool = new Map<string, Promise<string>>();
  readonly #transcoded = new Map<
    string,
    Promise<{ bytes: Uint8Array<ArrayBuffer>; mediaType: "audio/mpeg" | "audio/wav" }>
  >();
  readonly #probed = new Map<string, Promise<MediaMetadata>>();
  #spoolBytes = 0;
  #images: ReturnType<typeof createNodePiImages> | undefined;

  constructor(options: NodeMediaWorkerOptions = {}) {
    this.#spoolDir = options.spoolDir ?? join(tmpdir(), "rei-media-spool");
    this.#maxSpoolBytes = options.maxSpoolBytes ?? DEFAULT_MEDIA_SPOOL_MAX_BYTES;
    this.#ffmpegBin = options.ffmpegBin ?? "ffmpeg";
    this.#ffprobeBin = options.ffprobeBin ?? "ffprobe";
  }

  #imageProcessor(): ReturnType<typeof createNodePiImages> {
    this.#images ??= createNodePiImages();
    return this.#images;
  }

  async #spoolAttachment(attachments: AttachmentService, row: AttachmentRow): Promise<string> {
    const key = safeKey(row.object_id);
    const existing = this.#spool.get(key);
    if (existing) {
      try {
        await stat(existing.path);
        // Refresh LRU position.
        this.#spool.delete(key);
        this.#spool.set(key, existing);
        return existing.path;
      } catch {
        this.#spool.delete(key);
        this.#spoolBytes = Math.max(0, this.#spoolBytes - existing.bytes);
      }
    }
    const active = this.#inflightSpool.get(key);
    if (active) return active;
    const work = (async () => {
      await mkdir(this.#spoolDir, { recursive: true });
      const target = join(this.#spoolDir, key);
      const temp = `${target}.${crypto.randomUUID()}.tmp`;
      const { body, size } = await attachments.open(row);
      try {
        await pipeline(Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]), createWriteStream(temp));
        await rename(temp, target);
      } catch (error) {
        await rm(temp, { force: true }).catch(() => {});
        throw error;
      }
      const actualSize = (await stat(target).catch(() => ({ size }))).size;
      this.#spool.set(key, { path: target, bytes: actualSize });
      this.#spoolBytes += actualSize;
      await this.#evictIfNeeded(key);
      return target;
    })().finally(() => {
      this.#inflightSpool.delete(key);
    });
    this.#inflightSpool.set(key, work);
    return work;
  }

  async #evictIfNeeded(keepKey: string): Promise<void> {
    while (this.#spoolBytes > this.#maxSpoolBytes && this.#spool.size > 1) {
      const oldestKey = this.#spool.keys().next().value;
      if (!oldestKey || oldestKey === keepKey) break;
      const entry = this.#spool.get(oldestKey);
      this.#spool.delete(oldestKey);
      if (entry) {
        this.#spoolBytes = Math.max(0, this.#spoolBytes - entry.bytes);
        await rm(entry.path, { force: true }).catch(() => {});
      }
    }
  }

  async #withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    await mkdir(this.#spoolDir, { recursive: true });
    const dir = await mkdtemp(join(this.#spoolDir, "work-"));
    try {
      return await fn(dir);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async probeFile(filePath: string): Promise<MediaMetadata> {
    const fileStat = await stat(filePath).catch(() => undefined);
    const { stdout } = await runBinary(this.#ffprobeBin, buildFfprobeArgs(filePath), PROBE_TIMEOUT_MS);
    return parseFfprobeJson(stdout, fileStat?.size ?? 0);
  }

  async probeAttachment(attachments: AttachmentService, row: AttachmentRow): Promise<MediaMetadata> {
    const cached = this.#probed.get(row.object_id);
    if (cached) return cached;
    const work = (async () => {
      const path = await this.#spoolAttachment(attachments, row);
      return this.probeFile(path);
    })().catch((error) => {
      this.#probed.delete(row.object_id);
      throw error;
    });
    this.#probed.set(row.object_id, work);
    return work;
  }

  async extractFramesFromAttachment(
    attachments: AttachmentService,
    row: AttachmentRow,
    opts: ExtractFramesOptions,
  ): Promise<{ frames: ExtractedFrame[]; effectiveFps: number }> {
    const req = validateFrameRequest(opts);
    const inputPath = await this.#spoolAttachment(attachments, row);
    const processor = await this.#imageProcessor();
    return this.#withTempDir(async (workDir) => {
      const pattern = join(workDir, "frame-%04d.jpg");
      await runBinary(this.#ffmpegBin, buildExtractFramesArgs(inputPath, req, pattern), EXTRACT_TIMEOUT_MS);
      const files = (await readdir(workDir)).filter((name) => name.endsWith(".jpg")).sort();
      const frames: ExtractedFrame[] = [];
      for (let i = 0; i < files.length; i++) {
        const raw = await readFile(join(workDir, files[i]!));
        const fitted = await fitImage(new Uint8Array(raw), "image/jpeg", FRAME_LIMITS, processor);
        if (fitted.kind === "fitted") {
          frames.push({
            timestampSeconds: Number((req.startSeconds + i / req.fps).toFixed(3)),
            image: fitted.image,
          });
        }
      }
      return { frames, effectiveFps: req.fps };
    });
  }

  async extractAudioFromAttachment(
    attachments: AttachmentService,
    row: AttachmentRow,
    opts: ExtractAudioSliceOptions,
  ): Promise<ExtractedAudioSlice> {
    const req = validateAudioSliceRequest(opts);
    const inputPath = await this.#spoolAttachment(attachments, row);
    return this.#withTempDir(async (workDir) => {
      const outPath = join(workDir, "slice.mp3");
      await runBinary(
        this.#ffmpegBin,
        buildExtractAudioArgs(inputPath, req.startSeconds, req.durationSeconds, outPath),
        EXTRACT_TIMEOUT_MS,
      );
      const raw = await readFile(outPath);
      const bytes = new Uint8Array(raw.byteLength);
      bytes.set(raw);
      return { bytes, mediaType: "audio/mpeg", durationSeconds: req.durationSeconds };
    });
  }

  async transcodeAudioAttachment(
    attachments: AttachmentService,
    row: AttachmentRow,
    targetFormat: "mp3" | "wav",
  ): Promise<{ bytes: Uint8Array<ArrayBuffer>; mediaType: "audio/mpeg" | "audio/wav" }> {
    const cacheKey = `${row.object_id}:${targetFormat}`;
    const existing = this.#transcoded.get(cacheKey);
    if (existing) return existing;
    const work = (async () => {
      const inputPath = await this.#spoolAttachment(attachments, row);
      return this.#withTempDir(async (workDir) => {
        const outPath = join(workDir, `audio.${targetFormat}`);
        await runBinary(this.#ffmpegBin, buildTranscodeArgs(inputPath, targetFormat, outPath), EXTRACT_TIMEOUT_MS);
        const raw = await readFile(outPath);
        const bytes = new Uint8Array(raw.byteLength);
        bytes.set(raw);
        return {
          bytes,
          mediaType: targetFormat === "wav" ? ("audio/wav" as const) : ("audio/mpeg" as const),
        };
      });
    })().catch((error) => {
      this.#transcoded.delete(cacheKey);
      throw error;
    });
    this.#transcoded.set(cacheKey, work);
    return work;
  }

  async dispose(): Promise<void> {
    this.#spool.clear();
    this.#transcoded.clear();
    this.#probed.clear();
    this.#spoolBytes = 0;
    await rm(this.#spoolDir, { recursive: true, force: true }).catch(() => {});
  }
}
