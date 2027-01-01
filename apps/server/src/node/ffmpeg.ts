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
/** Converted audio kept in memory, so that a model's retry or the next turn does not convert it again. */
const MAX_TRANSCODED_BYTES = 64 * 1024 * 1024;
/** Files whose metadata is remembered. */
const MAX_PROBED = 500;

export interface NodeMediaWorkerOptions {
  spoolDir?: string;
  maxSpoolBytes?: number;
  ffmpegBin?: string;
  ffprobeBin?: string;
}

interface TranscodedAudio {
  bytes: Uint8Array<ArrayBuffer>;
  mediaType: "audio/mpeg" | "audio/wav";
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
  /** Least recently used first. `bytes` is 0 until the conversion is done. */
  readonly #transcoded = new Map<string, { work: Promise<TranscodedAudio>; bytes: number }>();
  #transcodedBytes = 0;
  readonly #probed = new Map<string, Promise<MediaMetadata>>();
  #spoolBytes = 0;
  /** What an earlier process left in the spool folder (a crash) is removed first: nothing here knows or counts it. */
  #clean: Promise<void> | undefined;
  #images: ReturnType<typeof createNodePiImages> | undefined;

  constructor(options: NodeMediaWorkerOptions = {}) {
    this.#spoolDir = options.spoolDir ?? join(tmpdir(), `rei-media-spool-${process.pid}`);
    this.#maxSpoolBytes = options.maxSpoolBytes ?? DEFAULT_MEDIA_SPOOL_MAX_BYTES;
    this.#ffmpegBin = options.ffmpegBin ?? "ffmpeg";
    this.#ffprobeBin = options.ffprobeBin ?? "ffprobe";
  }

  #imageProcessor(): ReturnType<typeof createNodePiImages> {
    this.#images ??= createNodePiImages();
    return this.#images;
  }

  async #prepareSpool(): Promise<void> {
    this.#clean ??= rm(this.#spoolDir, { recursive: true, force: true }).catch(() => undefined);
    await this.#clean;
    await mkdir(this.#spoolDir, { recursive: true });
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
      await this.#prepareSpool();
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
    await this.#prepareSpool();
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
    if (this.#probed.size > MAX_PROBED) this.#probed.delete(this.#probed.keys().next().value!);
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
  ): Promise<TranscodedAudio> {
    const cacheKey = `${row.object_id}:${targetFormat}`;
    const existing = this.#transcoded.get(cacheKey);
    if (existing) {
      // Now the most recently used.
      this.#transcoded.delete(cacheKey);
      this.#transcoded.set(cacheKey, existing);
      return existing.work;
    }
    const entry = { work: this.#transcode(attachments, row, targetFormat), bytes: 0 };
    this.#transcoded.set(cacheKey, entry);
    try {
      const audio = await entry.work;
      // Dropped meanwhile (its file was deleted): not counted.
      if (this.#transcoded.get(cacheKey) === entry) {
        entry.bytes = audio.bytes.byteLength;
        this.#transcodedBytes += entry.bytes;
        for (const key of [...this.#transcoded.keys()]) {
          if (this.#transcodedBytes <= MAX_TRANSCODED_BYTES) break;
          if (this.#transcoded.get(key)!.bytes > 0) this.#dropTranscoded(key);
        }
      }
      return audio;
    } catch (error) {
      if (this.#transcoded.get(cacheKey) === entry) this.#transcoded.delete(cacheKey);
      throw error;
    }
  }

  #dropTranscoded(key: string): void {
    this.#transcodedBytes -= this.#transcoded.get(key)?.bytes ?? 0;
    this.#transcoded.delete(key);
  }

  async #transcode(
    attachments: AttachmentService,
    row: AttachmentRow,
    targetFormat: "mp3" | "wav",
  ): Promise<TranscodedAudio> {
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
  }

  async forget(objectId: string): Promise<void> {
    this.#probed.delete(objectId);
    for (const format of ["mp3", "wav"]) this.#dropTranscoded(`${objectId}:${format}`);
    const key = safeKey(objectId);
    await this.#inflightSpool.get(key)?.catch(() => undefined);
    const entry = this.#spool.get(key);
    if (!entry) return;
    this.#spool.delete(key);
    this.#spoolBytes = Math.max(0, this.#spoolBytes - entry.bytes);
    await rm(entry.path, { force: true });
  }

  async dispose(): Promise<void> {
    this.#spool.clear();
    this.#transcoded.clear();
    this.#transcodedBytes = 0;
    this.#probed.clear();
    this.#spoolBytes = 0;
    await rm(this.#spoolDir, { recursive: true, force: true }).catch(() => {});
  }
}
