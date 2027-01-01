import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AttachmentService } from "../src/attachments/service.ts";
import { initializeDatabase } from "../src/db/schema.ts";
import {
  buildExtractAudioArgs,
  buildExtractFramesArgs,
  buildFfprobeArgs,
  buildTranscodeArgs,
  MediaBinaryMissingError,
  MediaValidationError,
  parseFfprobeJson,
  validateAudioSliceRequest,
  validateFrameRequest,
} from "../src/media/types.ts";
import { NodeMediaWorker } from "../src/node/ffmpeg.ts";
import { FolderFileObjectStore } from "../src/node/folder-object-store.ts";
import { openSqliteDb } from "../src/node/sqlite-db.ts";
import { FolderUploadSpool } from "../src/node/upload-spool.ts";
import { ObjectRegistry } from "../src/storage/registry.ts";
import { EventLog } from "../src/store/events.ts";
import { AppStore } from "../src/store/store.ts";
import type { Clock } from "../src/util/clock.ts";

const execFileAsync = promisify(execFile);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rei-ffmpeg-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function hasFfmpeg(): Promise<boolean> {
  try {
    await execFileAsync("ffmpeg", ["-version"]);
    await execFileAsync("ffprobe", ["-version"]);
    return true;
  } catch {
    return false;
  }
}

describe("media types and argument builders", () => {
  it("validates frame extraction bounds", () => {
    expect(() => validateFrameRequest({ startSeconds: -1, endSeconds: 2 })).toThrow(MediaValidationError);
    expect(() => validateFrameRequest({ startSeconds: 3, endSeconds: 3 })).toThrow(MediaValidationError);
    expect(() => validateFrameRequest({ startSeconds: 0, endSeconds: 2, fps: 0.05 })).toThrow(MediaValidationError);
    expect(() => validateFrameRequest({ startSeconds: 0, endSeconds: 2, fps: 9 })).toThrow(MediaValidationError);
    expect(() => validateFrameRequest({ startSeconds: 0, endSeconds: 2, maxFrames: 25 })).toThrow(MediaValidationError);
    expect(() => validateFrameRequest({ startSeconds: 0, endSeconds: 30, fps: 1, maxFrames: 12 })).toThrow(
      MediaValidationError,
    );
    expect(() =>
      validateFrameRequest({ startSeconds: 0, endSeconds: 2, crop: { x: -1, y: 0, width: 10, height: 10 } }),
    ).toThrow(MediaValidationError);

    const ok = validateFrameRequest({
      startSeconds: 1.5,
      endSeconds: 3.5,
      fps: 2,
      crop: { x: 10, y: 20, width: 100, height: 80 },
      size: { width: 320, height: 240 },
      maxFrames: 6,
    });
    expect(ok).toEqual({
      startSeconds: 1.5,
      endSeconds: 3.5,
      durationSeconds: 2,
      fps: 2,
      maxFrames: 6,
      crop: { x: 10, y: 20, width: 100, height: 80 },
      size: { width: 320, height: 240 },
    });
  });

  it("validates audio slice bounds", () => {
    expect(() => validateAudioSliceRequest({ startSeconds: 5, endSeconds: 2 })).toThrow(MediaValidationError);
    expect(() => validateAudioSliceRequest({ startSeconds: 0, endSeconds: 400 })).toThrow(MediaValidationError);
    expect(validateAudioSliceRequest({ startSeconds: 10, endSeconds: 25 })).toEqual({
      startSeconds: 10,
      endSeconds: 25,
      durationSeconds: 15,
    });
  });

  it("builds shell-free ffprobe and ffmpeg args with input seeking and protocol whitelist", () => {
    expect(buildFfprobeArgs("/tmp/v.mp4")).toContain("file,pipe");
    const frameArgs = buildExtractFramesArgs(
      "/tmp/v.mp4",
      validateFrameRequest({
        startSeconds: 4,
        endSeconds: 6,
        fps: 2,
        crop: { x: 10, y: 20, width: 80, height: 60 },
        size: { width: 400, height: 300 },
      }),
      "/tmp/out-%04d.jpg",
    );
    expect(frameArgs.indexOf("-ss")).toBeLessThan(frameArgs.indexOf("-i"));
    expect(frameArgs).toContain("file,pipe");
    expect(frameArgs).toContain("fps=2,crop=80:60:10:20,scale=400:300:force_original_aspect_ratio=decrease");

    const audioArgs = buildExtractAudioArgs("/tmp/v.mp4", 2, 5, "/tmp/out.mp3");
    expect(audioArgs.indexOf("-ss")).toBeLessThan(audioArgs.indexOf("-i"));
    expect(audioArgs).toContain("libmp3lame");

    expect(buildTranscodeArgs("/tmp/a.flac", "mp3", "/tmp/a.mp3")).toContain("libmp3lame");
    expect(buildTranscodeArgs("/tmp/a.flac", "wav", "/tmp/a.wav")).toContain("pcm_s16le");
  });

  it("parses ffprobe JSON output", () => {
    const meta = parseFfprobeJson(
      JSON.stringify({
        format: { duration: "12.345", size: "98765", format_name: "mov,mp4,m4a,3gp,3g2,mj2" },
        streams: [
          { codec_type: "video", codec_name: "h264", width: 1280, height: 720, avg_frame_rate: "30000/1001" },
          { codec_type: "audio", codec_name: "aac" },
        ],
      }),
    );
    expect(meta).toEqual({
      durationSeconds: 12.345,
      width: 1280,
      height: 720,
      sourceFps: 29.97,
      hasVideo: true,
      hasAudio: true,
      videoCodec: "h264",
      audioCodec: "aac",
      formatName: "mov,mp4,m4a,3gp,3g2,mj2",
      sizeBytes: 98765,
    });
  });

  it("throws MediaBinaryMissingError when ffmpeg/ffprobe are not installed", async () => {
    const worker = new NodeMediaWorker({
      spoolDir: join(dir, "spool"),
      ffmpegBin: "/nonexistent-rei-ffmpeg",
      ffprobeBin: "/nonexistent-rei-ffprobe",
    });
    await expect(worker.probeFile("/tmp/does-not-matter.mp4")).rejects.toBeInstanceOf(MediaBinaryMissingError);
  });
});

describe("NodeMediaWorker with real ffmpeg", () => {
  it("probes, extracts frames and audio slices, transcodes deterministically, and manages spool LRU", async () => {
    if (!(await hasFfmpeg())) return;

    const videoPath = join(dir, "sample.mp4");
    const flacPath = join(dir, "tone.flac");
    // 3s 320x240 video + 440Hz sine audio
    await execFileAsync("ffmpeg", [
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=red:s=320x240:d=3:r=10",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=16000:duration=3",
      "-c:v",
      "mpeg4",
      "-c:a",
      "aac",
      "-y",
      videoPath,
    ]);
    await execFileAsync("ffmpeg", [
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=880:sample_rate=16000:duration=1",
      "-c:a",
      "flac",
      "-y",
      flacPath,
    ]);

    const db = openSqliteDb(join(dir, "rei.sqlite"));
    initializeDatabase(db);
    const clock: Clock = { now: () => 1_700_000_000_000 };
    const store = new AppStore(db, clock, new EventLog(clock));
    const { session } = store.seedDefaultAgent();
    const objects = new FolderFileObjectStore(join(dir, "objects"));
    const registry = new ObjectRegistry(db, clock);
    const spool = new FolderUploadSpool(join(dir, "upload-spool"));
    const attachments = new AttachmentService(store, objects, registry, undefined, spool);

    const { readFileSync } = await import("node:fs");
    const videoAtt = await attachments.upload(
      session.id,
      new File([readFileSync(videoPath)], "sample.mp4", { type: "video/mp4" }),
    );
    const flacAtt = await attachments.upload(
      session.id,
      new File([readFileSync(flacPath)], "tone.flac", { type: "audio/flac" }),
    );
    const videoRow = attachments.row(videoAtt.id)!;
    const flacRow = attachments.row(flacAtt.id)!;

    // Small maxSpoolBytes so second attachment triggers LRU eviction of the first.
    const mediaSpoolDir = join(dir, "media-spool");
    const worker = new NodeMediaWorker({
      spoolDir: mediaSpoolDir,
      maxSpoolBytes: Math.max(videoRow.size, flacRow.size) + 1,
    });

    const meta = await worker.probeAttachment(attachments, videoRow);
    expect(meta.hasVideo).toBe(true);
    expect(meta.hasAudio).toBe(true);
    expect(meta.width).toBe(320);
    expect(meta.height).toBe(240);
    expect(meta.durationSeconds).toBeGreaterThan(2.5);

    const extracted = await worker.extractFramesFromAttachment(attachments, videoRow, {
      startSeconds: 0.5,
      endSeconds: 2.5,
      fps: 1,
      crop: { x: 0, y: 0, width: 160, height: 120 },
      size: { width: 80, height: 60 },
      maxFrames: 4,
    });
    expect(extracted.frames.length).toBeGreaterThanOrEqual(2);
    expect(extracted.frames[0]!.timestampSeconds).toBe(0.5);
    expect(extracted.frames[0]!.image.mimeType).toBe("image/jpeg");

    const audioSlice = await worker.extractAudioFromAttachment(attachments, videoRow, {
      startSeconds: 0,
      endSeconds: 1.5,
    });
    expect(audioSlice.mediaType).toBe("audio/mpeg");
    expect(audioSlice.bytes.byteLength).toBeGreaterThan(500);

    // Transcode FLAC -> MP3 twice and confirm identical cached output + LRU eviction of video spool file.
    const mp3a = await worker.transcodeAudioAttachment(attachments, flacRow, "mp3");
    const mp3b = await worker.transcodeAudioAttachment(attachments, flacRow, "mp3");
    expect(mp3a.mediaType).toBe("audio/mpeg");
    expect(mp3a.bytes).toEqual(mp3b.bytes);
    expect(existsSync(join(mediaSpoolDir, videoRow.object_id))).toBe(false);

    // A deleted file leaves nothing behind, in the folder or in memory.
    expect(existsSync(join(mediaSpoolDir, flacRow.object_id))).toBe(true);
    await worker.forget(flacRow.object_id);
    expect(existsSync(join(mediaSpoolDir, flacRow.object_id))).toBe(false);
    expect(await worker.transcodeAudioAttachment(attachments, flacRow, "mp3")).not.toBe(mp3a);

    // What a process that crashed left in the folder goes before the next one uses it.
    writeFileSync(join(mediaSpoolDir, "left-over"), "x");
    const next = new NodeMediaWorker({ spoolDir: mediaSpoolDir });
    await next.probeAttachment(attachments, flacRow);
    expect(existsSync(join(mediaSpoolDir, "left-over"))).toBe(false);
    await next.dispose();

    await worker.dispose();
    expect(existsSync(mediaSpoolDir)).toBe(false);
    db.close();
  });
});
