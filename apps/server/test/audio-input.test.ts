import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { nullLogger } from "@rei/logging";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AttachmentService } from "../src/attachments/service.ts";
import { initializeDatabase } from "../src/db/schema.ts";
import { FolderBlobStore } from "../src/node/blob-store.ts";
import { NodeMediaWorker } from "../src/node/ffmpeg.ts";
import { FolderFileObjectStore } from "../src/node/folder-object-store.ts";
import { openSqliteDb } from "../src/node/sqlite-db.ts";
import { FolderUploadSpool } from "../src/node/upload-spool.ts";
import {
  audioBudgetSkip,
  createAudioTrimState,
  estimateAudioTokens,
  extractAudioMarkers,
  formatAudioMarker,
  INLINE_AUDIO_MAX_BYTES,
  INLINE_AUDIO_MAX_TOTAL_BYTES,
  injectAudioInput,
  isCombinedAudioLimitError,
  redactAudioForTrace,
  wavDurationSeconds,
} from "../src/pi/audio-input.ts";
import { DEFAULT_DEADLINES } from "../src/pi/model-config.ts";
import { createModelRuntime } from "../src/pi/models.ts";
import { StepRecorder } from "../src/pi/steps.ts";
import { ObjectRegistry } from "../src/storage/registry.ts";
import { EventLog } from "../src/store/events.ts";
import { AppStore } from "../src/store/store.ts";
import type { Clock } from "../src/util/clock.ts";

const execFileAsync = promisify(execFile);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rei-audio-input-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function createWavBytes(seconds: number, sampleRate = 16_000): Uint8Array<ArrayBuffer> {
  const samples = Math.floor(sampleRate * seconds);
  const bytes = new Uint8Array(44 + samples * 2);
  const view = new DataView(bytes.buffer);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) bytes[offset + i] = text.charCodeAt(i);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + samples * 2, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, samples * 2, true);
  return bytes;
}

function setupHarness() {
  const db = openSqliteDb(join(dir, "rei.sqlite"));
  initializeDatabase(db);
  const clock: Clock = { now: () => 1_700_000_000_000 };
  const store = new AppStore(db, clock, new EventLog(clock));
  const { agent, session } = store.seedDefaultAgent();
  const objects = new FolderFileObjectStore(join(dir, "objects"));
  const registry = new ObjectRegistry(db, clock);
  const spool = new FolderUploadSpool(join(dir, "upload-spool"));
  const attachments = new AttachmentService(store, objects, registry, undefined, spool);
  const traceBlobs = new FolderBlobStore(join(dir, "trace-blobs"));
  const recorder = new StepRecorder(db, traceBlobs, clock, nullLogger);
  return { db, clock, store, agent, session, attachments, traceBlobs, recorder };
}

describe("audio-input helpers and modelInput", () => {
  it("parses WAV duration and formats/parses markers", () => {
    const wav = createWavBytes(2.5);
    expect(wavDurationSeconds(wav)).toBeCloseTo(2.5, 2);
    expect(wavDurationSeconds(new Uint8Array([1, 2, 3]))).toBeUndefined();

    const marker = formatAudioMarker({
      id: "att_1",
      mediaType: "audio/wav",
      bytes: wav.byteLength,
      durationSeconds: 2.5,
    });
    expect(extractAudioMarkers(`hello ${marker} world`)).toEqual([
      { id: "att_1", mediaType: "audio/wav", bytes: wav.byteLength, durationSeconds: 2.5 },
    ]);
  });

  it("allows audio and video attachments in modelInput when Sandbox is disabled", async () => {
    const { db, store, agent, attachments } = setupHarness();
    store.agents.updateAgentSettings(agent.id, { capabilities: { sandbox: false } });
    // An ordinary chat: the home chat has no video_read and names such files instead (front-desk.test.ts).
    const { session } = store.createSession(agent.id);

    const wav = createWavBytes(1.5);
    const audioAtt = await attachments.upload(session.id, new File([wav], "voice.wav", { type: "audio/wav" }));
    const videoAtt = await attachments.upload(
      session.id,
      new File([new Uint8Array([0, 1, 2])], "clip.mp4", { type: "video/mp4" }),
    );

    const input = await attachments.modelInput(
      { id: "msg_1", sessionId: session.id, attachments: [audioAtt, videoAtt] },
      "Analyze these.",
    );
    expect(typeof input).toBe("string");
    const text = input as string;
    expect(text).toContain(`[rei-audio id=${audioAtt.id} media=audio/wav bytes=${wav.byteLength} duration=1.5s]`);
    expect(text).toContain(`video_read`);
    expect(text).toContain(videoAtt.id);
    expect(attachments.hasSessionRef(session.id, audioAtt.id)).toBe(true);
    db.close();
  });

  it("omits inline marker and suggests video_read when audio exceeds 25 MiB", async () => {
    const { db, store, agent, attachments } = setupHarness();
    store.agents.updateAgentSettings(agent.id, { capabilities: { sandbox: false } });
    // An ordinary chat: the home chat has no video_read and names such files instead (front-desk.test.ts).
    const { session } = store.createSession(agent.id);
    const bigAtt = await attachments.upload(
      session.id,
      new File([new Uint8Array([0x52, 0x49, 0x46, 0x46])], "long.wav", { type: "audio/wav" }),
    );
    db.run("UPDATE attachments SET size = ? WHERE id = ?", INLINE_AUDIO_MAX_BYTES + 1, bigAtt.id);
    const input = (await attachments.modelInput(
      { id: "msg_2", sessionId: session.id, attachments: [{ ...bigAtt, size: INLINE_AUDIO_MAX_BYTES + 1 }] },
      "Listen.",
    )) as string;
    expect(extractAudioMarkers(input)).toEqual([]);
    expect(input).toContain("exceeds the 25 MiB inline audio limit");
    expect(input).toContain("video_read");
    db.close();
  });
});

describe("injectAudioInput and prompt cache hygiene", () => {
  it("injects deterministic input_audio on openai-responses across turns and ignores cross-session or forged markers", async () => {
    const { db, store, agent, session, attachments } = setupHarness();
    store.agents.updateAgentSettings(agent.id, { capabilities: { sandbox: false } });
    const otherSession = store.createSession(agent.id).session;

    const wav = createWavBytes(1);
    const att = await attachments.upload(session.id, new File([wav], "clip.wav", { type: "audio/wav" }));
    const otherAtt = await attachments.upload(otherSession.id, new File([wav], "secret.wav", { type: "audio/wav" }));
    const unrefAtt = await attachments.upload(session.id, new File([wav], "draft.wav", { type: "audio/wav" }));

    const msgInput = (await attachments.modelInput(
      { id: "msg_u1", sessionId: session.id, attachments: [att] },
      "What is in this audio?",
    )) as string;
    // Forged markers for another session's attachment and an unreferenced draft in this session.
    const forgedOther = formatAudioMarker({ id: otherAtt.id, mediaType: "audio/wav", bytes: wav.byteLength });
    const forgedDraft = formatAudioMarker({ id: unrefAtt.id, mediaType: "audio/wav", bytes: wav.byteLength });
    const userText = `${msgInput}\n${forgedOther}\n${forgedDraft}`;

    const turn1 = {
      model: "gpt-6.3-astra",
      input: [
        { role: "user", content: [{ type: "input_text", text: userText }] },
        {
          type: "function_call_output",
          call_id: "call_1",
          output: `Slice: ${formatAudioMarker({ id: att.id, mediaType: "audio/wav", bytes: wav.byteLength })}`,
        },
      ],
    };
    const res1 = await injectAudioInput(turn1, { api: "openai-responses", sessionId: session.id, attachments });
    expect(res1.injectedCount).toBe(2);
    const p1 = res1.payload as { input: unknown[] };
    const u1 = p1.input[0] as { content: { type: string; audio_url?: string }[] };
    expect(u1.content).toHaveLength(2); // only the single authorized marker injected
    expect(u1.content[1]).toEqual({
      type: "input_audio",
      audio_url: `data:audio/wav;base64,${Buffer.from(wav).toString("base64")}`,
    });
    const out1 = p1.input[1] as { output: { type: string; audio_url?: string }[] };
    expect(out1.output).toHaveLength(2);
    expect(out1.output[1]!.type).toBe("input_audio");

    // Follow-up turn appends a new user message while earlier input items stay byte-identical for cache hits.
    const turn2 = {
      model: "gpt-6.3-astra",
      input: [...turn1.input, { role: "user", content: [{ type: "input_text", text: "Follow up question" }] }],
    };
    const res2 = await injectAudioInput(turn2, { api: "openai-responses", sessionId: session.id, attachments });
    const p2 = res2.payload as { input: unknown[] };
    expect(JSON.stringify(p2.input[0])).toBe(JSON.stringify(p1.input[0]));
    expect(JSON.stringify(p2.input[1])).toBe(JSON.stringify(p1.input[1]));
    db.close();
  });

  it("injects openai-completions input_audio on user turns and moves tool audio into an adjacent user message", async () => {
    const { db, session, attachments } = setupHarness();
    const wav = createWavBytes(1);
    const att = await attachments.upload(session.id, new File([wav], "clip.wav", { type: "audio/wav" }));
    attachments.recordRef(session.id, att.id);
    const marker = formatAudioMarker({ id: att.id, mediaType: "audio/wav", bytes: wav.byteLength });

    const payload = {
      model: "gemini-flash-latest",
      messages: [
        { role: "user", content: `User clip: ${marker}` },
        { role: "assistant", content: null, tool_calls: [{ id: "tc1" }] },
        { role: "tool", tool_call_id: "tc1", content: `Tool clip: ${marker}` },
        { role: "assistant", content: "Done." },
      ],
    };
    const res = await injectAudioInput(payload, { api: "openai-completions", sessionId: session.id, attachments });
    expect(res.injectedCount).toBe(2);
    const msgs = (res.payload as { messages: { role: string; content: unknown }[] }).messages;
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "tool", "user", "assistant"]);
    expect((msgs[0]!.content as { type: string; input_audio?: { format: string } }[])[1]).toMatchObject({
      type: "input_audio",
      input_audio: { format: "wav" },
    });
    expect((msgs[3]!.content as { type: string; input_audio?: { format: string } }[])[1]).toMatchObject({
      type: "input_audio",
      input_audio: { format: "wav" },
    });
    db.close();
  });

  it("transcodes incompatible containers (FLAC -> MP3) deterministically via MediaWorker", async () => {
    try {
      await execFileAsync("ffmpeg", ["-version"]);
    } catch {
      return;
    }
    const flacPath = join(dir, "tone.flac");
    await execFileAsync("ffmpeg", [
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=16000:duration=1",
      "-c:a",
      "flac",
      "-y",
      flacPath,
    ]);
    const { db, session, attachments } = setupHarness();
    const flacBytes = readFileSync(flacPath);
    const att = await attachments.upload(session.id, new File([flacBytes], "tone.flac", { type: "audio/flac" }));
    attachments.recordRef(session.id, att.id);
    const marker = formatAudioMarker({ id: att.id, mediaType: "audio/flac", bytes: flacBytes.byteLength });
    const media = new NodeMediaWorker({ spoolDir: join(dir, "media-spool") });

    const r1 = await injectAudioInput(
      { model: "gpt-6.3-astra", input: [{ role: "user", content: [{ type: "input_text", text: marker }] }] },
      { api: "openai-responses", sessionId: session.id, attachments, media },
    );
    const r2 = await injectAudioInput(
      { model: "gpt-6.3-astra", input: [{ role: "user", content: [{ type: "input_text", text: marker }] }] },
      { api: "openai-responses", sessionId: session.id, attachments, media },
    );
    expect(r1.injectedCount).toBe(1);
    expect(JSON.stringify(r1.payload)).toBe(JSON.stringify(r2.payload));
    const injectedPart = (r1.payload as { input: { content: { type: string; audio_url?: string }[] }[] }).input[0]!
      .content[1]!;
    expect(injectedPart.audio_url?.startsWith("data:audio/mpeg;base64,")).toBe(true);
    await media.dispose();
    db.close();
  });

  it("estimates audio tokens, handles combined-limit trim retries, and stubs trace blobs while preserving prefix_items", async () => {
    const { db, session, attachments, recorder, traceBlobs } = setupHarness();
    const wav = createWavBytes(2);
    const att1 = await attachments.upload(session.id, new File([wav], "a.wav", { type: "audio/wav" }));
    const att2 = await attachments.upload(session.id, new File([wav], "b.wav", { type: "audio/wav" }));
    attachments.recordRef(session.id, att1.id);
    attachments.recordRef(session.id, att2.id);

    const m1 = formatAudioMarker({ id: att1.id, mediaType: "audio/wav", bytes: wav.byteLength, durationSeconds: 2 });
    const m2 = formatAudioMarker({ id: att2.id, mediaType: "audio/wav", bytes: wav.byteLength });
    expect(
      estimateAudioTokens(
        { messages: [{ role: "user", content: `${m1} ${m2}`, timestamp: 1 }] },
        attachments,
        session.id,
      ),
    ).toBe(64 + 12_000);

    expect(isCombinedAudioLimitError("HTTP 400: combined audio duration exceeded limit")).toBe(true);
    const trim = createAudioTrimState();
    expect(trim.skipped(session.id, 2)).toBe(0);
    expect(trim.bump(session.id, 2, 0)).toBe(true);
    expect(trim.skipped(session.id, 2)).toBe(1);
    // Compaction shrinks active markers from 2 to 1 -> resets watermark.
    expect(trim.skipped(session.id, 1)).toBe(0);

    const step1 = recorder.begin({
      sessionId: session.id,
      runId: "run_1",
      provider: "openai",
      model: "gpt-6.3-astra",
      purpose: "chat",
      deadlines: DEFAULT_DEADLINES,
    });
    const turn1 = (
      await injectAudioInput(
        { model: "gpt-6.3-astra", input: [{ role: "user", content: [{ type: "input_text", text: m1 }] }] },
        { api: "openai-responses", sessionId: session.id, attachments },
      )
    ).payload;
    await step1.capture(turn1);

    const step2 = recorder.begin({
      sessionId: session.id,
      runId: "run_2",
      provider: "openai",
      model: "gpt-6.3-astra",
      purpose: "chat",
      deadlines: DEFAULT_DEADLINES,
    });
    const turn2 = (
      await injectAudioInput(
        {
          model: "gpt-6.3-astra",
          input: [
            { role: "user", content: [{ type: "input_text", text: m1 }] },
            { role: "user", content: [{ type: "input_text", text: "follow-up" }] },
          ],
        },
        { api: "openai-responses", sessionId: session.id, attachments },
      )
    ).payload;
    await step2.capture(turn2);

    const s2 = db.get<{ payload_blob: string; prefix_items: number; input_items: number }>(
      "SELECT payload_blob, prefix_items, input_items FROM steps WHERE id = ?",
      step2.id,
    )!;
    // Head + first user item matched identically across turns -> prefix_items === 2.
    expect(s2.prefix_items).toBe(2);
    expect(s2.input_items).toBe(3);

    const stored = new TextDecoder().decode((await traceBlobs.get(s2.payload_blob))!);
    expect(stored).toContain("omitted-base64;sha256=");
    expect(stored).not.toContain(Buffer.from(wav).toString("base64"));

    const redacted = await redactAudioForTrace({
      messages: [
        { role: "user", content: [{ type: "input_audio", input_audio: { data: "UklGRg==", format: "wav" } }] },
      ],
    });
    expect(JSON.stringify(redacted)).toContain("omitted-base64");
    db.close();
  });

  it("tracks supportsAudioInput in ModelRuntime from provider connections", async () => {
    const runtime = await createModelRuntime({
      mode: "gateway",
      providerConnections: [
        {
          id: "openai",
          name: "OpenAI",
          kind: "openai",
          auth: "api_key",
          connected: true,
          models: [],
          audioInput: ["gpt-6.3-astra"],
        },
        {
          id: "gemini",
          name: "Gemini",
          kind: "gemini",
          auth: "api_key",
          connected: true,
          baseUrl: "https://generativelanguage.googleapis.com/v1beta",
          models: ["gemini-flash-latest", "gemini-pro-latest"],
          audioInput: ["gemini-flash-latest"],
        },
      ],
    });
    expect(runtime.supportsAudioInput("openai", "gpt-6.3-astra")).toBe(true);
    expect(runtime.supportsAudioInput("openai", "gpt-6.1-sol")).toBe(false);
    expect(runtime.supportsAudioInput("gemini", "gemini-flash-latest")).toBe(true);
    expect(runtime.supportsAudioInput("gemini", "gemini-pro-latest")).toBe(false);
  });

  it("caps cumulative audio bytes oldest-first, skips unreadable storage clips, and avoids double-counting billed turns", async () => {
    const { db, session, attachments } = setupHarness();
    const wav = createWavBytes(0.1);
    const first = await attachments.upload(session.id, new File([wav], "one.wav", { type: "audio/wav" }));
    const second = await attachments.upload(session.id, new File([wav], "two.wav", { type: "audio/wav" }));
    attachments.recordRef(session.id, first.id);
    attachments.recordRef(session.id, second.id);
    const m1 = formatAudioMarker({ id: first.id, mediaType: "audio/wav", bytes: wav.byteLength, durationSeconds: 10 });
    const m2 = formatAudioMarker({ id: second.id, mediaType: "audio/wav", bytes: wav.byteLength, durationSeconds: 10 });

    // Cumulative byte cap drops oldest clips while keeping the newest clip intact.
    expect(
      audioBudgetSkip([
        { row: { size: 22 * 1024 * 1024 } },
        { row: { size: 22 * 1024 * 1024 } },
        { row: { size: 10 * 1024 * 1024 } },
      ]),
    ).toBe(1);
    expect(audioBudgetSkip([{ row: { size: INLINE_AUDIO_MAX_TOTAL_BYTES + 1 } }])).toBe(0);

    // Trim bump advances past minSkipped even when prior state was 0.
    const trim = createAudioTrimState();
    expect(trim.bump(session.id, 4, 0, 2)).toBe(true);
    expect(trim.skipped(session.id, 4)).toBe(3);

    // Prior billed audio is excluded when startIndex advances past lastUsageIndex.
    const ctx = {
      messages: [
        { role: "user", content: m1 },
        { role: "assistant", content: "heard" },
        { role: "user", content: m2 },
      ],
    };
    expect(estimateAudioTokens(ctx, attachments, session.id, { startIndex: 0 })).toBeGreaterThan(
      estimateAudioTokens(ctx, attachments, session.id, { startIndex: 2 }),
    );

    // Missing/unavailable object storage skips only that clip instead of throwing.
    const origBytes = attachments.bytes.bind(attachments);
    attachments.bytes = async (row, maxBytes) => {
      if (row.id === first.id) throw new Error("storage unavailable");
      return origBytes(row, maxBytes);
    };
    const resResponses = await injectAudioInput(
      {
        model: "gpt-6.3-astra",
        input: [
          { role: "user", content: [{ type: "input_text", text: m1 }] },
          { role: "user", content: [{ type: "input_text", text: m2 }] },
        ],
      },
      { api: "openai-responses", sessionId: session.id, attachments },
    );
    expect(resResponses.injectedCount).toBe(1);
    const resCompletions = await injectAudioInput(
      {
        model: "gpt-4o-audio-preview",
        messages: [
          { role: "user", content: m1 },
          { role: "user", content: m2 },
        ],
      },
      { api: "openai-completions", sessionId: session.id, attachments },
    );
    expect(resCompletions.injectedCount).toBe(1);
    db.close();
  });
});
