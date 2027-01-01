import type { ImageContent } from "@earendil-works/pi-ai";
import type { AttachmentRow, AttachmentService } from "../attachments/service.ts";

export const MIN_FPS = 0.1;
export const MAX_FPS = 8;
export const DEFAULT_FPS = 1;
export const DEFAULT_MAX_FRAMES = 12;
export const HARD_MAX_FRAMES = 24;
export const DEFAULT_AUDIO_SLICE_SECONDS = 120;
export const HARD_MAX_AUDIO_SLICE_SECONDS = 300;
export const PROBE_TIMEOUT_MS = 15_000;
export const EXTRACT_TIMEOUT_MS = 30_000;
export const DEFAULT_MEDIA_SPOOL_MAX_BYTES = 2 * 1024 * 1024 * 1024;

export class MediaBinaryMissingError extends Error {
  readonly binary: string;
  constructor(binary: string) {
    super(
      `${binary} is not installed on this host. Install ffmpeg (which includes ffprobe) to process audio and video.`,
    );
    this.name = "MediaBinaryMissingError";
    this.binary = binary;
  }
}

export class MediaValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MediaValidationError";
  }
}

export interface MediaMetadata {
  durationSeconds: number;
  width: number | null;
  height: number | null;
  sourceFps: number | null;
  hasVideo: boolean;
  hasAudio: boolean;
  videoCodec: string | null;
  audioCodec: string | null;
  formatName: string | null;
  sizeBytes: number;
}

export interface VideoCrop {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface VideoFrameSize {
  width: number;
  height: number;
}

export interface ExtractFramesOptions {
  startSeconds: number;
  endSeconds: number;
  fps?: number;
  crop?: VideoCrop;
  size?: VideoFrameSize;
  maxFrames?: number;
}

export interface ExtractedFrame {
  timestampSeconds: number;
  image: ImageContent;
}

export interface ExtractAudioSliceOptions {
  startSeconds: number;
  endSeconds: number;
  maxSeconds?: number;
}

export interface ExtractedAudioSlice {
  bytes: Uint8Array<ArrayBuffer>;
  mediaType: "audio/mpeg";
  durationSeconds: number;
}

export interface MediaWorker {
  probeFile(filePath: string): Promise<MediaMetadata>;
  probeAttachment(attachments: AttachmentService, row: AttachmentRow): Promise<MediaMetadata>;
  extractFramesFromAttachment(
    attachments: AttachmentService,
    row: AttachmentRow,
    opts: ExtractFramesOptions,
  ): Promise<{ frames: ExtractedFrame[]; effectiveFps: number }>;
  extractAudioFromAttachment(
    attachments: AttachmentService,
    row: AttachmentRow,
    opts: ExtractAudioSliceOptions,
  ): Promise<ExtractedAudioSlice>;
  transcodeAudioAttachment(
    attachments: AttachmentService,
    row: AttachmentRow,
    targetFormat: "mp3" | "wav",
  ): Promise<{ bytes: Uint8Array<ArrayBuffer>; mediaType: "audio/mpeg" | "audio/wav" }>;
  /** The file was deleted: what was kept of it for reading it again goes too. */
  forget?(objectId: string): Promise<void>;
  dispose?(): Promise<void> | void;
}

export interface ValidatedFrameRequest {
  startSeconds: number;
  endSeconds: number;
  durationSeconds: number;
  fps: number;
  maxFrames: number;
  crop?: VideoCrop;
  size?: VideoFrameSize;
}

function finiteNonNegative(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 0) throw new MediaValidationError(`${name} must be a non-negative number.`);
  return value;
}

function positiveInt(value: number, name: string): number {
  if (!Number.isInteger(value) || value <= 0) throw new MediaValidationError(`${name} must be a positive integer.`);
  return value;
}

export function validateFrameRequest(opts: ExtractFramesOptions): ValidatedFrameRequest {
  const startSeconds = finiteNonNegative(opts.startSeconds, "startSeconds");
  const endSeconds = finiteNonNegative(opts.endSeconds, "endSeconds");
  if (endSeconds <= startSeconds) throw new MediaValidationError("endSeconds must be greater than startSeconds.");
  const fpsRaw = opts.fps ?? DEFAULT_FPS;
  if (!Number.isFinite(fpsRaw) || fpsRaw < MIN_FPS || fpsRaw > MAX_FPS) {
    throw new MediaValidationError(`fps must be between ${MIN_FPS} and ${MAX_FPS}.`);
  }
  const maxFrames = opts.maxFrames ?? DEFAULT_MAX_FRAMES;
  if (!Number.isInteger(maxFrames) || maxFrames < 1 || maxFrames > HARD_MAX_FRAMES) {
    throw new MediaValidationError(`maxFrames must be an integer between 1 and ${HARD_MAX_FRAMES}.`);
  }
  const durationSeconds = endSeconds - startSeconds;
  const estimatedFrames = Math.floor(durationSeconds * fpsRaw + 1e-6) + 1;
  if (estimatedFrames > maxFrames) {
    throw new MediaValidationError(
      `Requested window (${durationSeconds.toFixed(2)}s at ${fpsRaw} fps) would extract ~${estimatedFrames} frames, above the limit of ${maxFrames}. Narrow the time range or lower fps.`,
    );
  }
  let crop: VideoCrop | undefined;
  if (opts.crop) {
    if (
      !Number.isFinite(opts.crop.x) ||
      !Number.isFinite(opts.crop.y) ||
      opts.crop.x < 0 ||
      opts.crop.y < 0 ||
      !Number.isFinite(opts.crop.width) ||
      !Number.isFinite(opts.crop.height) ||
      opts.crop.width <= 0 ||
      opts.crop.height <= 0
    ) {
      throw new MediaValidationError("crop requires x >= 0, y >= 0, width > 0, and height > 0.");
    }
    crop = {
      x: Math.round(opts.crop.x),
      y: Math.round(opts.crop.y),
      width: positiveInt(Math.round(opts.crop.width), "crop.width"),
      height: positiveInt(Math.round(opts.crop.height), "crop.height"),
    };
  }
  let size: VideoFrameSize | undefined;
  if (opts.size) {
    size = {
      width: positiveInt(Math.round(opts.size.width), "size.width"),
      height: positiveInt(Math.round(opts.size.height), "size.height"),
    };
  }
  return {
    startSeconds,
    endSeconds,
    durationSeconds,
    fps: fpsRaw,
    maxFrames,
    ...(crop ? { crop } : {}),
    ...(size ? { size } : {}),
  };
}

export function validateAudioSliceRequest(opts: ExtractAudioSliceOptions): {
  startSeconds: number;
  endSeconds: number;
  durationSeconds: number;
} {
  const startSeconds = finiteNonNegative(opts.startSeconds, "startSeconds");
  const endSeconds = finiteNonNegative(opts.endSeconds, "endSeconds");
  if (endSeconds <= startSeconds) throw new MediaValidationError("endSeconds must be greater than startSeconds.");
  const maxSeconds = Math.min(opts.maxSeconds ?? DEFAULT_AUDIO_SLICE_SECONDS, HARD_MAX_AUDIO_SLICE_SECONDS);
  const durationSeconds = endSeconds - startSeconds;
  if (durationSeconds > maxSeconds) {
    throw new MediaValidationError(
      `Requested audio window (${durationSeconds.toFixed(1)}s) exceeds the ${maxSeconds}s slice limit. Request a shorter window.`,
    );
  }
  return { startSeconds, endSeconds, durationSeconds };
}

export function buildFfprobeArgs(filePath: string): string[] {
  return ["-v", "error", "-protocol_whitelist", "file,pipe", "-show_format", "-show_streams", "-of", "json", filePath];
}

export function buildExtractFramesArgs(filePath: string, req: ValidatedFrameRequest, outputPattern: string): string[] {
  const filters: string[] = [`fps=${req.fps}`];
  if (req.crop) filters.push(`crop=${req.crop.width}:${req.crop.height}:${req.crop.x}:${req.crop.y}`);
  if (req.size) filters.push(`scale=${req.size.width}:${req.size.height}:force_original_aspect_ratio=decrease`);
  return [
    "-nostdin",
    "-hide_banner",
    "-loglevel",
    "error",
    "-protocol_whitelist",
    "file,pipe",
    "-ss",
    String(req.startSeconds),
    "-i",
    filePath,
    "-t",
    String(req.durationSeconds),
    "-an",
    "-vf",
    filters.join(","),
    "-frames:v",
    String(req.maxFrames),
    "-q:v",
    "3",
    outputPattern,
  ];
}

export function buildExtractAudioArgs(
  filePath: string,
  startSeconds: number,
  durationSeconds: number,
  outputPath: string,
): string[] {
  return [
    "-nostdin",
    "-hide_banner",
    "-loglevel",
    "error",
    "-protocol_whitelist",
    "file,pipe",
    "-ss",
    String(startSeconds),
    "-i",
    filePath,
    "-t",
    String(durationSeconds),
    "-vn",
    "-ac",
    "1",
    "-ar",
    "16000",
    "-c:a",
    "libmp3lame",
    "-b:a",
    "64k",
    "-f",
    "mp3",
    "-y",
    outputPath,
  ];
}

export function buildTranscodeArgs(inputPath: string, targetFormat: "mp3" | "wav", outputPath: string): string[] {
  const codecArgs =
    targetFormat === "wav" ? ["-c:a", "pcm_s16le", "-f", "wav"] : ["-c:a", "libmp3lame", "-b:a", "64k", "-f", "mp3"];
  return [
    "-nostdin",
    "-hide_banner",
    "-loglevel",
    "error",
    "-protocol_whitelist",
    "file,pipe",
    "-i",
    inputPath,
    "-vn",
    "-ac",
    "1",
    "-ar",
    "16000",
    ...codecArgs,
    "-y",
    outputPath,
  ];
}

function parseFrameRate(raw: unknown): number | null {
  if (typeof raw !== "string" || !raw) return null;
  const parts = raw.split("/");
  if (parts.length === 1) {
    const n = Number(parts[0]);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    return Number.isFinite(num) && Number.isFinite(den) && den > 0 && num > 0 ? Number((num / den).toFixed(3)) : null;
  }
  return null;
}

export function parseFfprobeJson(raw: string, fallbackSizeBytes = 0): MediaMetadata {
  const parsed = JSON.parse(raw) as {
    format?: { duration?: unknown; size?: unknown; format_name?: unknown };
    streams?: {
      codec_type?: unknown;
      codec_name?: unknown;
      width?: unknown;
      height?: unknown;
      avg_frame_rate?: unknown;
      r_frame_rate?: unknown;
      duration?: unknown;
    }[];
  };
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const video = streams.find((s) => s?.codec_type === "video");
  const audio = streams.find((s) => s?.codec_type === "audio");
  const num = (v: unknown) => {
    const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : Number.NaN;
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  };
  const durationSeconds = num(parsed.format?.duration) ?? num(video?.duration) ?? num(audio?.duration) ?? 0;
  const sizeBytes = num(parsed.format?.size) ?? fallbackSizeBytes;
  return {
    durationSeconds,
    width: typeof video?.width === "number" && video.width > 0 ? video.width : null,
    height: typeof video?.height === "number" && video.height > 0 ? video.height : null,
    sourceFps: parseFrameRate(video?.avg_frame_rate) ?? parseFrameRate(video?.r_frame_rate),
    hasVideo: Boolean(video),
    hasAudio: Boolean(audio),
    videoCodec: typeof video?.codec_name === "string" ? video.codec_name : null,
    audioCodec: typeof audio?.codec_name === "string" ? audio.codec_name : null,
    formatName: typeof parsed.format?.format_name === "string" ? parsed.format.format_name : null,
    sizeBytes,
  };
}
