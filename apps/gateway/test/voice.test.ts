import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nullLogger } from "@rei/logging";
import {
  type GatewayCallRecord,
  GEMINI_LIVE_TRANSCRIBE_MODEL,
  VOICE_CLOSE_DENIED,
  type VoiceModelsResponse,
  type VoiceServerMessage,
} from "@rei/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { createGatewayApps } from "../src/core/proxy.ts";
import { createRedactor } from "../src/core/redact.ts";
import {
  buildBatchAudioChatPayload,
  buildGeminiTranscribeSetup,
  encodeWavPcm16,
  geminiLiveWsUrl,
  parseBatchTranscriptResponse,
  parseGeminiLiveFrame,
} from "../src/core/voice.ts";
import { FileCredentialStore } from "../src/node/credstore.ts";
import { FileProviderManager } from "../src/node/providers.ts";
import { FileSecretStore } from "../src/node/secretstore.ts";
import { attachGatewayVoiceWs } from "../src/node/voice-ws.ts";
import { noopCallLog } from "./noop-calls.ts";

const STANDIN = "test-standin-voice";
const GEMINI_KEY = "test-gemini-secret-key";
const STT_KEY = "test-stt-secret-key";

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return (server.address() as AddressInfo).port;
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function collectMessages(ws: WebSocket): {
  messages: VoiceServerMessage[];
  waitFor(pred: (m: VoiceServerMessage) => boolean): Promise<VoiceServerMessage>;
  waitClose(): Promise<{ code: number; reason: string }>;
} {
  const messages: VoiceServerMessage[] = [];
  const waiters: { pred: (m: VoiceServerMessage) => boolean; resolve: (m: VoiceServerMessage) => void }[] = [];
  ws.on("message", (data) => {
    const parsed = JSON.parse(data.toString()) as VoiceServerMessage;
    messages.push(parsed);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i]!.pred(parsed)) {
        waiters[i]!.resolve(parsed);
        waiters.splice(i, 1);
      }
    }
  });
  return {
    messages,
    waitFor(pred) {
      const found = messages.find(pred);
      if (found) return Promise.resolve(found);
      return new Promise((resolve) => waiters.push({ pred, resolve }));
    },
    waitClose() {
      if (ws.readyState === WebSocket.CLOSED) return Promise.resolve({ code: 1000, reason: "" });
      return new Promise((resolve) => ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() })));
    },
  };
}

describe("voice core helpers", () => {
  it("encodes a valid 44-byte RIFF/WAVE PCM16 header", () => {
    const pcm = new Uint8Array([1, 0, 2, 0, 3, 0, 4, 0]);
    const wav = encodeWavPcm16(pcm, 16_000, 1);
    expect(wav.byteLength).toBe(44 + pcm.byteLength);
    expect(Buffer.from(wav.subarray(0, 4)).toString("ascii")).toBe("RIFF");
    expect(Buffer.from(wav.subarray(8, 12)).toString("ascii")).toBe("WAVE");
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    expect(view.getUint32(4, true)).toBe(36 + pcm.byteLength);
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(pcm.byteLength);
    expect(Array.from(wav.subarray(44))).toEqual(Array.from(pcm));
  });

  it("builds Gemini BidiGenerateContent WebSocket URL at origin root", () => {
    expect(geminiLiveWsUrl("https://generativelanguage.googleapis.com/v1beta")).toBe(
      "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
    );
    expect(geminiLiveWsUrl("http://127.0.0.1:9999/v1beta")).toBe(
      "ws://127.0.0.1:9999/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
    );
  });

  it("builds Manual VAD setup payload with SMART/VERBATIM mode and vocabulary", () => {
    const smart = buildGeminiTranscribeSetup({
      model: GEMINI_LIVE_TRANSCRIBE_MODEL,
      mode: "smart",
      language: "en-US",
      vocabulary: ["Rei", "Kura", " "],
    });
    expect(smart.setup.model).toBe("models/gemini-transcribe-live-1");
    expect(smart.setup.generationConfig.responseModalities).toEqual(["TEXT"]);
    expect(smart.setup.realtimeInputConfig.automaticActivityDetection.disabled).toBe(true);
    expect(smart.setup.inputAudioTranscription).toEqual({
      mode: "SMART",
      languageCodes: ["en-US"],
      customVocabulary: ["Rei", "Kura"],
    });
    const verbatim = buildGeminiTranscribeSetup({ model: "models/custom", mode: "verbatim" });
    expect(verbatim.setup.inputAudioTranscription).toEqual({
      mode: "VERBATIM",
      languageCodes: [],
    });
  });

  it("parses Gemini live frames including empty final text and usage", () => {
    expect(parseGeminiLiveFrame({ setupComplete: {} }).setupComplete).toBe(true);
    const interim = parseGeminiLiveFrame({ serverContent: { interimInputTranscription: { text: "hel" } } });
    expect(interim.interimText).toBe("hel");
    const emptyFinal = parseGeminiLiveFrame({
      serverContent: { inputTranscription: { languageCode: "en-US" }, turnComplete: true },
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 12 },
    });
    expect(emptyFinal.hasFinal).toBe(true);
    expect(emptyFinal.finalText).toBe("");
    expect(emptyFinal.language).toBe("en-US");
    expect(emptyFinal.turnComplete).toBe(true);
    expect(emptyFinal.usage).toEqual({ inputTokens: 100, outputTokens: 12, cachedInputTokens: 0 });
  });

  it("builds and parses batch chat/responses/transcriptions payloads", () => {
    const chat = buildBatchAudioChatPayload({
      api: "chat",
      model: "audio-chat",
      wavBase64: "AAAA",
      mode: "smart",
      language: "ja-JP",
      vocabulary: ["Yashiki"],
    });
    expect("messages" in chat).toBe(true);
    const responses = buildBatchAudioChatPayload({
      api: "responses",
      model: "gpt-6.3-astra",
      wavBase64: "AAAA",
      mode: "verbatim",
    });
    expect("input" in responses).toBe(true);
    expect(parseBatchTranscriptResponse("transcriptions", JSON.stringify({ text: " Hi there. " }))).toBe("Hi there.");
    expect(
      parseBatchTranscriptResponse("chat", JSON.stringify({ choices: [{ message: { content: " Hello. " } }] })),
    ).toBe("Hello.");
    expect(
      parseBatchTranscriptResponse(
        "responses",
        JSON.stringify({ output: [{ type: "message", content: [{ type: "output_text", text: " Done. " }] }] }),
      ),
    ).toBe("Done.");
  });
});

describe("gateway voice models & WebSocket bridge", () => {
  let dir: string;
  let providers: FileProviderManager;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "rei-gw-voice-"));
    providers = new FileProviderManager(
      join(dir, "secret", "providers.json"),
      new FileCredentialStore(join(dir, "secret", "credentials.json")),
    );
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function setupGateway(records: GatewayCallRecord[] = [], fetchImpl: typeof globalThis.fetch = fetch) {
    return createGatewayApps({
      standin: STANDIN,
      reiBudget: { providers: { gem: 1 }, defaultProvider: null, search: null, embeddings: null, reads: null },
      tokens: {
        accessToken: async () => "oauth-token",
        status: async () => ({ signedIn: false, accessExpiresInS: null }),
      },
      providers,
      calls: { ...noopCallLog(), insert: (r) => records.push(r) },
      models: () => [],
      version: "0.3.1",
      upstreams: [],
      redactor: createRedactor(),
      log: nullLogger,
      secrets: new FileSecretStore(join(dir, "secret", "gateway-state.json")),
      fetch: fetchImpl,
    });
  }

  it("lists streaming Gemini live models before batch transcription and audioInput models", async () => {
    await providers.save({
      id: "whisper",
      name: "Whisper",
      kind: "transcription",
      baseUrl: "http://127.0.0.1:1/v1",
      apiKey: STT_KEY,
      models: ["whisper-1"],
    });
    await providers.save({
      id: "audio-llm",
      name: "Audio LLM",
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:2/v1",
      apiKey: STT_KEY,
      models: ["omni-1"],
      audioInput: ["omni-1"],
    });
    await providers.save({
      id: "gem",
      name: "Gemini",
      kind: "gemini",
      baseUrl: "http://127.0.0.1:3/v1beta",
      apiKey: GEMINI_KEY,
      models: ["gemini-3-flash"],
    });
    const built = setupGateway();
    const res = await built.internal.request("http://gw/voice/models", {
      headers: { authorization: `Bearer ${STANDIN}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as VoiceModelsResponse;
    expect(body.models.map((m) => ({ id: m.id, api: m.api, streaming: m.streaming }))).toEqual([
      { id: "gem/gemini-transcribe-live-1", api: "gemini-live", streaming: true },
      { id: "whisper/whisper-1", api: "transcriptions", streaming: false },
      { id: "audio-llm/omni-1", api: "chat", streaming: false },
    ]);
  });

  it("rejects unauthorized WebSocket upgrades with 4401", async () => {
    const built = setupGateway();
    const server = createServer();
    const closeVoice = attachGatewayVoiceWs(server, built.voice);
    const port = await listen(server);
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/voice/transcribe`, {
        headers: { authorization: "Bearer wrong-token" },
      });
      const closed = await new Promise<{ code: number }>((resolve) => ws.once("close", (code) => resolve({ code })));
      expect(closed.code).toBe(VOICE_CLOSE_DENIED);
    } finally {
      closeVoice();
      await closeServer(server);
    }
  });

  it("bridges live Gemini BidiGenerateContent streaming with Manual VAD and logs usage", async () => {
    const seen: { setup?: unknown; events: unknown[]; apiKey?: string } = { events: [] };
    const geminiServer = createServer();
    const geminiWss = new WebSocketServer({
      server: geminiServer,
      path: "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
    });
    geminiWss.on("connection", (ws, req) => {
      seen.apiKey = String(req.headers["x-goog-api-key"] ?? "");
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as {
          setup?: unknown;
          realtimeInput?: {
            activityStart?: unknown;
            audio?: { data?: string; mimeType?: string };
            activityEnd?: unknown;
            audioStreamEnd?: boolean;
          };
        };
        if (msg.setup) {
          seen.setup = msg.setup;
          ws.send(JSON.stringify({ setupComplete: {} }));
          return;
        }
        seen.events.push(msg.realtimeInput);
        if (msg.realtimeInput?.audio) {
          ws.send(JSON.stringify({ serverContent: { interimInputTranscription: { text: "hello world" } } }));
        }
        if (msg.realtimeInput?.audioStreamEnd) {
          ws.send(
            JSON.stringify({
              serverContent: {
                inputTranscription: { text: "Hello, world.", languageCode: "en-US" },
                turnComplete: true,
              },
              usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 5 },
            }),
          );
        }
      });
    });
    const geminiPort = await listen(geminiServer);
    await providers.save({
      id: "gem",
      name: "Gemini",
      kind: "gemini",
      baseUrl: `http://127.0.0.1:${geminiPort}/v1beta`,
      apiKey: GEMINI_KEY,
      models: ["gemini-3-flash"],
    });

    const records: GatewayCallRecord[] = [];
    const built = setupGateway(records);
    const gwServer = createServer();
    const closeVoice = attachGatewayVoiceWs(gwServer, built.voice);
    const gwPort = await listen(gwServer);

    try {
      const ws = new WebSocket(`ws://127.0.0.1:${gwPort}/voice/transcribe`, {
        headers: { authorization: `Bearer ${STANDIN}` },
      });
      const col = collectMessages(ws);
      await new Promise<void>((resolve) => ws.once("open", () => resolve()));
      ws.send(
        JSON.stringify({
          type: "start",
          model: `gem/${GEMINI_LIVE_TRANSCRIBE_MODEL}`,
          sampleRate: 16_000,
          channels: 1,
          encoding: "pcm_s16le",
          mode: "smart",
          vocabulary: ["Rei"],
        }),
      );
      const ready = await col.waitFor((m) => m.type === "ready");
      expect(ready).toMatchObject({ type: "ready", streaming: true, mode: "smart" });
      ws.send(Buffer.alloc(3200, 1));
      const interim = await col.waitFor((m) => m.type === "interim");
      expect(interim).toEqual({ type: "interim", text: "hello world" });
      ws.send(JSON.stringify({ type: "stop" }));
      const final = await col.waitFor((m) => m.type === "final");
      expect(final).toMatchObject({ type: "final", text: "Hello, world.", language: "en-US" });
      await col.waitClose();

      expect(seen.apiKey).toBe(GEMINI_KEY);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        provider: "gem",
        model: GEMINI_LIVE_TRANSCRIBE_MODEL,
        status: 200,
        usage: { inputTokens: 50, outputTokens: 5, cachedInputTokens: 0 },
      });
      // Budget slot was released cleanly so a second admission succeeds.
      const second = built.voice.admit("gem");
      expect(second.ok).toBe(true);
      if (second.ok) second.release();
    } finally {
      closeVoice();
      geminiWss.close();
      await closeServer(gwServer);
      await closeServer(geminiServer);
    }
  });

  it("handles batch transcription fallback and chat input_audio fallback", async () => {
    let seenMultipart = false;
    let seenChatAudio = false;
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/audio/transcriptions")) {
        seenMultipart = init?.body instanceof FormData;
        return new Response(JSON.stringify({ text: "batch transcript" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/chat/completions")) {
        const body = JSON.parse(String(init?.body)) as { messages: { content: { type: string }[] }[] };
        seenChatAudio = body.messages[0]?.content.some((p) => p.type === "input_audio") ?? false;
        return new Response(JSON.stringify({ choices: [{ message: { content: "smart chat transcript" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    await providers.save({
      id: "whisper",
      name: "Whisper",
      kind: "transcription",
      baseUrl: "http://stt.local/v1",
      apiKey: STT_KEY,
      models: ["whisper-1"],
    });
    await providers.save({
      id: "audio-chat",
      name: "Audio Chat",
      kind: "openai-compatible",
      baseUrl: "http://chat.local/v1",
      apiKey: STT_KEY,
      models: ["audio-1"],
      audioInput: ["audio-1"],
    });

    const built = setupGateway([], fakeFetch);
    const gwServer = createServer();
    const closeVoice = attachGatewayVoiceWs(gwServer, built.voice);
    const gwPort = await listen(gwServer);

    try {
      for (const [model, expected] of [
        ["whisper/whisper-1", "batch transcript"],
        ["audio-chat/audio-1", "smart chat transcript"],
      ] as const) {
        const ws = new WebSocket(`ws://127.0.0.1:${gwPort}/voice/transcribe`, {
          headers: { authorization: `Bearer ${STANDIN}` },
        });
        const col = collectMessages(ws);
        await new Promise<void>((resolve) => ws.once("open", () => resolve()));
        ws.send(
          JSON.stringify({
            type: "start",
            model,
            sampleRate: 16_000,
            channels: 1,
            encoding: "pcm_s16le",
            mode: "smart",
          }),
        );
        const ready = await col.waitFor((m) => m.type === "ready");
        expect(ready).toMatchObject({ type: "ready", streaming: false });
        ws.send(Buffer.alloc(3200, 2));
        ws.send(JSON.stringify({ type: "stop" }));
        const final = await col.waitFor((m) => m.type === "final");
        expect(final).toMatchObject({ type: "final", text: expected });
        await col.waitClose();
      }
      expect(seenMultipart).toBe(true);
      expect(seenChatAudio).toBe(true);
    } finally {
      closeVoice();
      await closeServer(gwServer);
    }
  });
});
