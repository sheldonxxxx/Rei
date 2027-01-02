// Control-plane voice transcription WebSocket: GET /api/voice/transcribe.
// Authenticates just like `browser-live.ts` (cookie + sameOrigin for web, Authorization: Bearer for native, live device
// revocation), enriches `start` with saved voice settings and session vocabulary, and relays audio/events to the
// gateway's `/voice/transcribe` WebSocket (or runs a local simulated stream in faux mode).
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { GatewayVoiceStart, VoiceClientMessage, VoiceMode, VoiceModel, VoiceServerMessage } from "@rei/protocol";
import { SESSION_COOKIE, VOICE_CLOSE_DENIED } from "@rei/protocol";
import { type RawData, WebSocket, WebSocketServer } from "ws";
import { type AuthService, bearerToken } from "../auth/service.ts";
import type { AppStore } from "../store/store.ts";
import type { Logger } from "../util/log.ts";
import { collectSessionVocabulary, FAUX_VOICE_MODEL, readVoiceSettings, resolveVoiceModel } from "../voice/settings.ts";
import { cookieValue, sameOrigin } from "./browser-live.ts";
import type { VoiceGatewayClient } from "./gateway-voice.ts";
import type { UpgradeHandler } from "./upgrades.ts";

const PATH = "/api/voice/transcribe";
const PING_MS = 25_000;
const MAX_PAYLOAD = 128 * 1024;

const FAUX_PHRASES = [
  "hello",
  "hello this is",
  "hello this is a live",
  "hello this is a live voice input test",
  "Hello, this is a live voice input test.",
];

const hostOf = (url: string | undefined): string | undefined => {
  if (!url) return undefined;
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
};

function sendJson(ws: WebSocket, msg: VoiceServerMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function rawToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

export interface VoiceWsDeps {
  voice?: VoiceGatewayClient;
  faux?: boolean;
  auth: AuthService;
  store: AppStore;
  log: Logger;
  publicUrl?: string | undefined;
}

export function voiceTranscribeUpgrade(deps: VoiceWsDeps): UpgradeHandler {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });

  const handle = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      let unwatchRevocation: (() => void) | undefined;
      let upstream: WebSocket | undefined;
      let authed = false;
      let closed = false;
      let started = false;
      let fauxMode = false;
      let fauxBytes = 0;
      let fauxStartedAt = 0;
      let fauxIndex = -1;
      const queued: { data: RawData; isBinary: boolean }[] = [];
      const queuedForUpstream: { data: RawData; isBinary: boolean }[] = [];

      const closeUpstream = () => {
        if (upstream && upstream.readyState !== WebSocket.CLOSED && upstream.readyState !== WebSocket.CLOSING) {
          upstream.terminate();
        }
        upstream = undefined;
      };

      const cleanup = () => {
        if (closed) return;
        closed = true;
        unwatchRevocation?.();
        unwatchRevocation = undefined;
        closeUpstream();
      };

      const deny = () => {
        if (ws.readyState === WebSocket.OPEN) ws.close(VOICE_CLOSE_DENIED, "denied");
        cleanup();
      };

      const fail = (
        code: Extract<VoiceServerMessage, { type: "error" }>["code"],
        message: string,
        retryable = false,
      ) => {
        sendJson(ws, { type: "error", code, message, retryable });
        cleanup();
        if (ws.readyState === WebSocket.OPEN) ws.close(1000, code);
      };

      const alive = setInterval(() => ws.readyState === ws.OPEN && ws.ping(), PING_MS);
      alive.unref();
      ws.on("close", () => {
        clearInterval(alive);
        cleanup();
      });
      ws.on("error", () => {
        cleanup();
        ws.terminate();
      });

      const handleStart = async (msg: Extract<VoiceClientMessage, { type: "start" }>) => {
        if (msg.sampleRate !== 16_000 || msg.channels !== 1 || msg.encoding !== "pcm_s16le") {
          fail("bad_request", "Voice input requires 16 kHz mono 16-bit PCM audio.");
          return;
        }
        const settings = readVoiceSettings(deps.store);
        let available: VoiceModel[] = [];
        if (deps.voice) {
          try {
            available = await deps.voice.models();
          } catch {
            // gateway unreachable — handled as not_configured below
          }
        } else if (deps.faux) {
          available = [FAUX_VOICE_MODEL];
        }
        if (closed) return;
        const resolved = resolveVoiceModel(settings, available);
        if (!resolved) {
          fail(
            "not_configured",
            settings.voiceModel
              ? "The selected voice model is unavailable. Choose another in Settings → Providers → Transcription."
              : "No voice input model is configured. Add Gemini or a transcription provider in Settings → Providers → Transcription.",
          );
          return;
        }
        const mode: VoiceMode = resolved.supportsSmart ? (msg.mode ?? settings.mode) : "verbatim";
        const language = (msg.language ?? settings.language).trim();
        const vocabulary = collectSessionVocabulary(deps.store, msg.sessionId, settings.vocabulary);

        if (resolved.id === FAUX_VOICE_MODEL.id && !deps.voice) {
          fauxMode = true;
          fauxStartedAt = Date.now();
          sendJson(ws, {
            type: "ready",
            provider: resolved.provider,
            model: resolved.model,
            streaming: true,
            mode,
          });
          return;
        }

        const voice = deps.voice;
        if (!voice) {
          fail("not_configured", "Voice input gateway is not configured.");
          return;
        }
        const token = await voice.token();
        if (!token) {
          fail("not_configured", "Rei's gateway credential is unavailable.");
          return;
        }
        if (closed) return;

        const payload: GatewayVoiceStart = {
          type: "start",
          model: resolved.id,
          sampleRate: msg.sampleRate,
          channels: msg.channels,
          encoding: msg.encoding,
          mode,
          ...(language ? { language } : {}),
          ...(vocabulary.length > 0 ? { vocabulary } : {}),
        };

        const sock = new WebSocket(voice.wsUrl(), {
          headers: { authorization: `Bearer ${token}` },
          perMessageDeflate: false,
        });
        upstream = sock;

        sock.on("open", () => {
          if (closed) {
            sock.terminate();
            return;
          }
          sock.send(JSON.stringify(payload));
          for (const item of queuedForUpstream.splice(0)) {
            sock.send(item.isBinary ? rawToBuffer(item.data) : rawToBuffer(item.data).toString("utf8"), {
              binary: item.isBinary,
            });
          }
        });
        sock.on("message", (data: RawData, isBinary: boolean) => {
          if (closed || isBinary || ws.readyState !== ws.OPEN) return;
          ws.send(rawToBuffer(data).toString("utf8"));
        });
        sock.on("error", () => {
          if (closed) return;
          deps.log.warn("voice.gateway_ws_error");
          fail("provider_error", "Could not connect to the voice transcription gateway.", true);
        });
        sock.on("close", (code, reason) => {
          if (closed) return;
          cleanup();
          if (ws.readyState === WebSocket.OPEN) {
            ws.close(code === 1000 || code === VOICE_CLOSE_DENIED ? code : 1000, reason.toString("utf8").slice(0, 100));
          }
        });
      };

      const dispatch = (data: RawData, isBinary: boolean) => {
        if (closed) return;
        if (isBinary) {
          if (!started) return;
          if (fauxMode) {
            fauxBytes += rawToBuffer(data).byteLength;
            const nextIdx = Math.min(FAUX_PHRASES.length - 2, Math.floor(fauxBytes / 9600));
            if (nextIdx > fauxIndex && nextIdx >= 0) {
              fauxIndex = nextIdx;
              sendJson(ws, { type: "interim", text: FAUX_PHRASES[nextIdx]! });
            }
            return;
          }
          if (upstream && upstream.readyState === WebSocket.OPEN) {
            upstream.send(rawToBuffer(data), { binary: true });
          } else if (queuedForUpstream.length < 200) {
            queuedForUpstream.push({ data, isBinary: true });
          }
          return;
        }
        const text = rawToBuffer(data).toString("utf8");
        let parsed: VoiceClientMessage;
        try {
          parsed = JSON.parse(text) as VoiceClientMessage;
        } catch {
          fail("bad_request", "Invalid voice message.");
          return;
        }
        if (parsed.type === "start") {
          if (started) {
            fail("bad_request", "Voice session already started.");
            return;
          }
          started = true;
          void handleStart(parsed);
          return;
        }
        if (parsed.type === "stop") {
          if (!started) return;
          if (fauxMode) {
            sendJson(ws, {
              type: "final",
              text: fauxBytes > 0 ? FAUX_PHRASES[FAUX_PHRASES.length - 1]! : "",
              language: "en-US",
              durationMs: Math.max(0, Date.now() - fauxStartedAt),
            });
            cleanup();
            if (ws.readyState === WebSocket.OPEN) ws.close(1000, "done");
            return;
          }
          if (upstream && upstream.readyState === WebSocket.OPEN) {
            upstream.send(text);
          } else if (queuedForUpstream.length < 200) {
            queuedForUpstream.push({ data, isBinary: false });
          }
          return;
        }
        if (parsed.type === "cancel") {
          cleanup();
          if (ws.readyState === WebSocket.OPEN) ws.close(1000, "cancelled");
          return;
        }
        fail("bad_request", "Unknown voice message.");
      };

      ws.on("message", (data: RawData, isBinary: boolean) => {
        if (closed) return;
        if (authed) dispatch(data, isBinary);
        else if (queued.length < 32) queued.push({ data, isBinary });
      });

      void (async () => {
        const bearer = bearerToken(req.headers.authorization);
        if (!bearer) {
          const forwarded = req.headers["x-forwarded-host"];
          const hosts = [req.headers.host, Array.isArray(forwarded) ? forwarded[0] : forwarded, hostOf(deps.publicUrl)];
          if (!sameOrigin(req.headers.origin, ...hosts)) return deny();
        }
        const device = await deps.auth.device(bearer ?? cookieValue(req.headers.cookie, SESSION_COOKIE));
        if (!device) return deny();
        if (ws.readyState !== ws.OPEN) return;
        unwatchRevocation = deps.auth.watchDeviceRevocation(device.id, deny);
        if (!unwatchRevocation) return deny();
        authed = true;
        for (const item of queued.splice(0)) dispatch(item.data, item.isBinary);
      })().catch((error: unknown) => {
        deps.log.warn("voice.upgrade_failed", { error: error instanceof Error ? error.name : "error" });
        cleanup();
        if (ws.readyState === WebSocket.OPEN) ws.close(1011, "error");
      });
    });
  };

  return {
    matches: (pathname) => pathname === PATH,
    handle,
    close: () => {
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    },
  };
}
