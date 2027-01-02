import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { nullLogger } from "@rei/logging";
import { SESSION_COOKIE, VOICE_CLOSE_DENIED, type VoiceModel, type VoiceServerMessage } from "@rei/protocol";
import { describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { voiceTranscribeUpgrade } from "../src/node/voice-ws.ts";
import {
  collectSessionVocabulary,
  FAUX_VOICE_MODEL,
  readVoiceSettings,
  resolveVoiceModel,
  writeVoiceSettings,
} from "../src/voice/settings.ts";

function makeMetaStore() {
  const data = new Map<string, string>();
  return {
    metaGet: (k: string) => data.get(k),
    metaSet: (k: string, v: string | null) => {
      if (v === null) data.delete(k);
      else data.set(k, v);
    },
  };
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return (server.address() as AddressInfo).port;
}

describe("voice settings helpers", () => {
  it("reads defaults and persists sanitized voice settings", () => {
    const store = makeMetaStore();
    expect(readVoiceSettings(store)).toEqual({
      voiceModel: null,
      mode: "smart",
      language: "",
      vocabulary: [],
      autoSend: false,
    });
    writeVoiceSettings(store, {
      voiceModel: "gem/gemini-transcribe-live-1",
      mode: "verbatim",
      language: " ja-JP ",
      vocabulary: ["Rei", "rei", " Kura ", ""],
      autoSend: true,
    });
    expect(readVoiceSettings(store)).toEqual({
      voiceModel: "gem/gemini-transcribe-live-1",
      mode: "verbatim",
      language: "ja-JP",
      vocabulary: ["Rei", "Kura"],
      autoSend: true,
    });
  });

  it("prefers streaming models in automatic mode and respects explicit choices", () => {
    const batch: VoiceModel = {
      id: "whisper/whisper-1",
      provider: "whisper",
      providerName: "Whisper",
      model: "whisper-1",
      api: "transcriptions",
      streaming: false,
      supportsSmart: false,
    };
    const live: VoiceModel = {
      id: "gem/gemini-transcribe-live-1",
      provider: "gem",
      providerName: "Gemini",
      model: "gemini-transcribe-live-1",
      api: "gemini-live",
      streaming: true,
      supportsSmart: true,
    };
    expect(resolveVoiceModel({ voiceModel: null }, [batch, live])?.id).toBe(live.id);
    expect(resolveVoiceModel({ voiceModel: null }, [batch])?.id).toBe(batch.id);
    expect(resolveVoiceModel({ voiceModel: batch.id }, [batch, live])?.id).toBe(batch.id);
    expect(resolveVoiceModel({ voiceModel: "gone/model" }, [batch, live])).toBeNull();
  });

  it("merges session agent name and title into biasing vocabulary", () => {
    const vocab = collectSessionVocabulary(
      {
        sessions: { getSession: () => ({ agentId: "a1", title: "Portfolio Review" }) },
        agents: { getAgent: () => ({ name: "Rei" }) },
      },
      "s1",
      ["Yashiki", "rei"],
    );
    expect(vocab).toEqual(["Yashiki", "rei", "Portfolio Review"]);
  });
});

describe("voice WebSocket upgrade handler", () => {
  const makeAuth = (validToken: string) => ({
    device: async (token: string | undefined) => (token === validToken ? { id: "dev-1" } : undefined),
    watchDeviceRevocation: () => () => {},
  });
  const GOOD_TOKEN = "good-device-bearer-token-12345";
  const DEV_TOKEN = "dev-device-bearer-token-67890";

  it("rejects bad cookie/origin and accepts valid bearer in faux mode", async () => {
    const store = makeMetaStore();
    const handler = voiceTranscribeUpgrade({
      faux: true,
      auth: makeAuth(GOOD_TOKEN) as never,
      store: {
        ...store,
        sessions: { getSession: () => undefined },
        agents: { getAgent: () => undefined },
      } as never,
      log: nullLogger,
    });
    const server = createServer();
    server.on("upgrade", (req, sock, head) => handler.handle(req, sock, head));
    const port = await listen(server);
    try {
      const denied = new WebSocket(`ws://127.0.0.1:${port}/api/voice/transcribe`, {
        headers: { origin: "https://evil.example", cookie: `${SESSION_COOKIE}=${GOOD_TOKEN}` },
      });
      const deniedCode = await new Promise<number>((resolve) => denied.once("close", (c) => resolve(c)));
      expect(deniedCode).toBe(VOICE_CLOSE_DENIED);

      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/voice/transcribe`, {
        headers: { authorization: `Bearer ${GOOD_TOKEN}` },
      });
      const msgs: VoiceServerMessage[] = [];
      ws.on("message", (d) => msgs.push(JSON.parse(d.toString()) as VoiceServerMessage));
      await new Promise<void>((resolve) => ws.once("open", () => resolve()));
      ws.send(JSON.stringify({ type: "start", sampleRate: 16_000, channels: 1, encoding: "pcm_s16le" }));
      await new Promise((r) => setTimeout(r, 40));
      ws.send(Buffer.alloc(10_000, 1));
      await new Promise((r) => setTimeout(r, 40));
      ws.send(JSON.stringify({ type: "stop" }));
      await new Promise<void>((resolve) => ws.once("close", () => resolve()));
      expect(msgs.some((m) => m.type === "ready" && m.model === FAUX_VOICE_MODEL.model)).toBe(true);
      expect(msgs.some((m) => m.type === "interim")).toBe(true);
      expect(msgs.some((m) => m.type === "final" && m.text.length > 0)).toBe(true);
    } finally {
      handler.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("relays enriched start payload, audio chunks, and events to gateway WebSocket", async () => {
    const gwServer = createServer();
    const gwWss = new WebSocketServer({ server: gwServer, path: "/voice/transcribe" });
    let seenStart: Record<string, unknown> | undefined;
    let seenBinary = 0;
    gwWss.on("connection", (sock) => {
      sock.on("message", (data, isBinary) => {
        if (isBinary) {
          seenBinary += Buffer.from(data as Buffer).byteLength;
          sock.send(JSON.stringify({ type: "interim", text: "testing relay" }));
          return;
        }
        const msg = JSON.parse(data.toString()) as { type: string };
        if (msg.type === "start") {
          seenStart = msg as unknown as Record<string, unknown>;
          sock.send(
            JSON.stringify({
              type: "ready",
              provider: "gem",
              model: "gemini-transcribe-live-1",
              streaming: true,
              mode: "smart",
            }),
          );
        } else if (msg.type === "stop") {
          sock.send(JSON.stringify({ type: "final", text: "Testing relay.", durationMs: 500 }));
          sock.close(1000, "done");
        }
      });
    });
    const gwPort = await listen(gwServer);
    const store = makeMetaStore();
    writeVoiceSettings(store, { vocabulary: ["Hashi"] });
    const handler = voiceTranscribeUpgrade({
      voice: {
        models: async () => [
          {
            id: "gem/gemini-transcribe-live-1",
            provider: "gem",
            providerName: "Gemini",
            model: "gemini-transcribe-live-1",
            api: "gemini-live",
            streaming: true,
            supportsSmart: true,
          },
        ],
        wsUrl: () => `ws://127.0.0.1:${gwPort}/voice/transcribe`,
        token: async () => "standin",
      },
      auth: makeAuth(DEV_TOKEN) as never,
      store: {
        ...store,
        sessions: { getSession: () => ({ agentId: "a1", title: "Voice Spec" }) },
        agents: { getAgent: () => ({ name: "Rei" }) },
      } as never,
      log: nullLogger,
    });
    const server = createServer();
    server.on("upgrade", (req, sock, head) => handler.handle(req, sock, head));
    const port = await listen(server);
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/voice/transcribe`, {
        headers: { authorization: `Bearer ${DEV_TOKEN}` },
      });
      const msgs: VoiceServerMessage[] = [];
      ws.on("message", (d) => msgs.push(JSON.parse(d.toString()) as VoiceServerMessage));
      await new Promise<void>((resolve) => ws.once("open", () => resolve()));
      ws.send(
        JSON.stringify({ type: "start", sampleRate: 16_000, channels: 1, encoding: "pcm_s16le", sessionId: "s1" }),
      );
      await new Promise((r) => setTimeout(r, 40));
      ws.send(Buffer.alloc(3200, 3));
      await new Promise((r) => setTimeout(r, 40));
      ws.send(JSON.stringify({ type: "stop" }));
      await new Promise<void>((resolve) => ws.once("close", () => resolve()));
      expect(seenStart).toMatchObject({
        type: "start",
        model: "gem/gemini-transcribe-live-1",
        mode: "smart",
        vocabulary: ["Hashi", "Rei", "Voice Spec"],
      });
      expect(seenBinary).toBe(3200);
      expect(msgs).toContainEqual({ type: "interim", text: "testing relay" });
      expect(msgs).toContainEqual({ type: "final", text: "Testing relay.", durationMs: 500 });
    } finally {
      handler.close();
      gwWss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await new Promise<void>((resolve) => gwServer.close(() => resolve()));
    }
  });
});
