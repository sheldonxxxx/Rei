// Gateway WebSocket bridge for live streaming voice input (Gemini BidiGenerateContent) and batch fallback
// (OpenAI `/v1/audio/transcriptions` or `input_audio` chat/responses). Mounted on the internal listener ONLY at
// `/voice/transcribe`, authenticated with Rei's standin bearer token.
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { classifyError } from "@rei/logging";
import type { GatewayVoiceStart, VoiceErrorCode, VoiceMode, VoiceServerMessage } from "@rei/protocol";
import { VOICE_CLOSE_DENIED } from "@rei/protocol";
import { type RawData, WebSocket, WebSocketServer } from "ws";
import { REI_CALLER_ID } from "../core/callers.ts";
import type { VoiceGatewayContext, VoiceResolvedModel } from "../core/proxy.ts";
import {
  buildBatchAudioChatPayload,
  buildGeminiTranscribeSetup,
  encodeWavPcm16,
  geminiLiveWsUrl,
  parseBatchTranscriptResponse,
  parseGeminiLiveFrame,
  VOICE_CHANNELS,
  VOICE_FINAL_TIMEOUT_MS,
  VOICE_IDLE_MS,
  VOICE_MAX_BATCH_PCM_BYTES,
  VOICE_MAX_LIVE_MS,
  VOICE_SAMPLE_RATE,
} from "../core/voice.ts";

const PATH = "/voice/transcribe";
const MAX_PAYLOAD = 128 * 1024;
const BATCH_TIMEOUT_MS = 120_000;

export interface GatewayVoiceServerLike {
  on(event: "upgrade", listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
}

function bearerToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() || undefined;
}

function sendJson(ws: WebSocket, msg: VoiceServerMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function providerErrorMessage(text: string, status: number, redact: (s: string) => string): string {
  if (status === 401 || status === 403) return `HTTP ${status}: the provider refused the API key.`;
  if (status >= 300 && status < 400) return `HTTP ${status}: the provider redirected.`;
  try {
    const parsed = JSON.parse(text) as { error?: { message?: unknown } } | { error?: { message?: unknown } }[];
    const err = Array.isArray(parsed) ? parsed[0]?.error : parsed.error;
    if (typeof err?.message === "string" && err.message.trim()) {
      return `HTTP ${status}: ${redact(err.message.trim().slice(0, 300))}`;
    }
  } catch {
    // not JSON
  }
  return `HTTP ${status}: transcription request failed.`;
}

function concatBytes(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

/** Attaches the internal `/voice/transcribe` WebSocket handler to a gateway HTTP server. */
export function attachGatewayVoiceWs(server: GatewayVoiceServerLike, voice: VoiceGatewayContext): () => void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });
  const active = new Set<WebSocket>();

  const handleUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    let pathname: string;
    try {
      pathname = new URL(req.url ?? "/", "http://x").pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== PATH) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      active.add(ws);
      ws.on("close", () => active.delete(ws));
      ws.on("error", () => ws.terminate());
      void handleClient(ws, req, voice);
    });
  };

  server.on("upgrade", handleUpgrade);
  return () => {
    for (const ws of active) ws.terminate();
    active.clear();
    wss.close();
  };
}

async function handleClient(client: WebSocket, req: IncomingMessage, voice: VoiceGatewayContext): Promise<void> {
  let closed = false;
  let authed = false;
  let started = false;
  let stopping = false;
  let releaseBudget: (() => void) | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let maxTimer: ReturnType<typeof setTimeout> | undefined;
  let finalTimer: ReturnType<typeof setTimeout> | undefined;
  let upstream: WebSocket | undefined;
  let abortBatch: AbortController | undefined;

  const clearTimers = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (maxTimer) clearTimeout(maxTimer);
    if (finalTimer) clearTimeout(finalTimer);
    idleTimer = maxTimer = finalTimer = undefined;
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearTimers();
    abortBatch?.abort();
    abortBatch = undefined;
    if (upstream && upstream.readyState !== WebSocket.CLOSED && upstream.readyState !== WebSocket.CLOSING) {
      upstream.terminate();
    }
    upstream = undefined;
    releaseBudget?.();
    releaseBudget = undefined;
  };

  const failAndClose = (code: VoiceErrorCode, message: string, retryable: boolean) => {
    sendJson(client, { type: "error", code, message: voice.redactor.redact(message), retryable });
    cleanup();
    if (client.readyState === WebSocket.OPEN) client.close(1000, code);
  };

  const resetIdle = (onTimeout: () => void) => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(onTimeout, VOICE_IDLE_MS);
    idleTimer.unref();
  };

  let onAudioChunk: ((chunk: Buffer) => void) | undefined;
  let onStop: (() => void) | undefined;
  const queuedMessages: { data: RawData; isBinary: boolean }[] = [];
  const preAuthMessages: { data: RawData; isBinary: boolean }[] = [];

  client.on("close", cleanup);
  client.on("error", cleanup);

  const handleMessage = (data: RawData, isBinary: boolean) => {
    if (closed) return;
    if (!authed) {
      if (preAuthMessages.length < 32) preAuthMessages.push({ data, isBinary });
      return;
    }
    if (isBinary) {
      if (!started || stopping) return;
      if (onAudioChunk) onAudioChunk(rawDataToBuffer(data));
      else if (queuedMessages.length < 200) queuedMessages.push({ data, isBinary: true });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawDataToBuffer(data).toString("utf8"));
    } catch {
      failAndClose("bad_request", "Invalid voice control message.", false);
      return;
    }
    if (!parsed || typeof parsed !== "object" || typeof (parsed as { type?: unknown }).type !== "string") {
      failAndClose("bad_request", "Invalid voice control message.", false);
      return;
    }
    const msg = parsed as { type: string };
    if (msg.type === "cancel") {
      cleanup();
      if (client.readyState === WebSocket.OPEN) client.close(1000, "cancelled");
      return;
    }
    if (msg.type === "stop") {
      if (!started || stopping) return;
      stopping = true;
      onStop?.();
      return;
    }
    if (msg.type === "start") {
      if (started) {
        failAndClose("bad_request", "Voice session already started.", false);
        return;
      }
      started = true;
      void startSession(parsed as GatewayVoiceStart);
      return;
    }
    failAndClose("bad_request", "Unknown voice control message.", false);
  };

  client.on("message", handleMessage);

  const token = bearerToken(req.headers.authorization);
  if (!(await voice.verifyStandin(token))) {
    cleanup();
    if (client.readyState === WebSocket.OPEN) client.close(VOICE_CLOSE_DENIED, "denied");
    return;
  }
  if (closed) return;
  authed = true;
  for (const item of preAuthMessages.splice(0)) handleMessage(item.data, item.isBinary);

  const startSession = async (start: GatewayVoiceStart) => {
    if (
      start.sampleRate !== VOICE_SAMPLE_RATE ||
      start.channels !== VOICE_CHANNELS ||
      start.encoding !== "pcm_s16le" ||
      typeof start.model !== "string"
    ) {
      failAndClose("bad_request", "Voice stream must be 16 kHz mono 16-bit PCM with a valid model.", false);
      return;
    }
    const resolved = await voice.resolve(start.model);
    if (!resolved) {
      failAndClose(
        "not_configured",
        "That voice model is not configured. Check Settings → Providers → Transcription.",
        false,
      );
      return;
    }
    if (closed) return;
    const admission = voice.admit(resolved.connection.id);
    if (!admission.ok) {
      failAndClose("rate_limited", "Too many calls to this provider right now. Try again shortly.", true);
      return;
    }
    releaseBudget = admission.release;
    const mode: VoiceMode = start.mode === "verbatim" ? "verbatim" : "smart";
    const callStarted = voice.now();
    const t0 = performance.now();

    const record = (
      status: number,
      usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number } | null,
      errorCode: string | null,
    ) => {
      try {
        voice.recordCall({
          caller: REI_CALLER_ID,
          provider: resolved.connection.id,
          stepId: null,
          model: resolved.model,
          startedAt: callStarted,
          firstByteMs: null,
          totalMs: Math.round(performance.now() - t0),
          status,
          usage,
          limit: null,
          error: errorCode ? { code: errorCode } : null,
        });
      } catch (cause) {
        voice.log.error("voice.calllog_failed", classifyError(cause));
      }
    };

    if (resolved.api === "gemini-live") {
      runGeminiLive(resolved, start, mode, callStarted, record);
    } else {
      runBatch(resolved, start, mode, callStarted, record);
    }
    // Replay any audio frames queued while `voice.resolve` was running.
    for (const item of queuedMessages.splice(0)) {
      if (item.isBinary) onAudioChunk?.(rawDataToBuffer(item.data));
    }
    if (stopping) onStop?.();
  };

  const runGeminiLive = (
    resolved: VoiceResolvedModel,
    start: GatewayVoiceStart,
    mode: VoiceMode,
    callStarted: number,
    record: (
      status: number,
      usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number } | null,
      errorCode: string | null,
    ) => void,
  ) => {
    const url = geminiLiveWsUrl(resolved.connection.baseUrl);
    const pendingAudio: Buffer[] = [];
    let pendingBytes = 0;
    let setupDone = false;
    let finalized = false;
    let lastInterim = "";
    let hasFinal = false;
    let finalText = "";
    let detectedLanguage: string | undefined;
    let usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number } | null = null;

    const sendAudioUpstream = (chunk: Buffer) => {
      if (upstream && upstream.readyState === WebSocket.OPEN) {
        upstream.send(
          JSON.stringify({
            realtimeInput: {
              audio: {
                data: chunk.toString("base64"),
                mimeType: `audio/pcm;rate=${VOICE_SAMPLE_RATE}`,
              },
            },
          }),
        );
      }
    };

    const finishSuccess = () => {
      if (finalized || closed) return;
      finalized = true;
      const text = (hasFinal ? finalText : lastInterim).trim();
      const durationMs = Math.max(0, voice.now() - callStarted);
      record(200, usage, null);
      sendJson(client, {
        type: "final",
        text,
        ...(detectedLanguage ? { language: detectedLanguage } : {}),
        durationMs,
      });
      cleanup();
      if (client.readyState === WebSocket.OPEN) client.close(1000, "done");
    };

    const sock = new WebSocket(url, {
      headers: resolved.key ? { "x-goog-api-key": resolved.key } : undefined,
      perMessageDeflate: false,
    });
    upstream = sock;

    onAudioChunk = (chunk) => {
      resetIdle(() => failAndClose("timeout", "Voice input timed out after 30 seconds without audio.", true));
      if (!setupDone) {
        if (pendingBytes + chunk.byteLength <= 1024 * 1024) {
          pendingAudio.push(chunk);
          pendingBytes += chunk.byteLength;
        }
        return;
      }
      sendAudioUpstream(chunk);
    };

    onStop = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (maxTimer) clearTimeout(maxTimer);
      if (sock.readyState === WebSocket.OPEN && setupDone) {
        sock.send(JSON.stringify({ realtimeInput: { activityEnd: {} } }));
        sock.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
        finalTimer = setTimeout(() => {
          finishSuccess();
        }, VOICE_FINAL_TIMEOUT_MS);
        finalTimer.unref();
      } else {
        finishSuccess();
      }
    };

    maxTimer = setTimeout(() => {
      if (!stopping) {
        stopping = true;
        onStop?.();
      }
    }, VOICE_MAX_LIVE_MS);
    maxTimer.unref();
    resetIdle(() => failAndClose("timeout", "Voice input timed out after 30 seconds without audio.", true));

    sock.on("open", () => {
      if (closed) {
        sock.terminate();
        return;
      }
      sock.send(
        JSON.stringify(
          buildGeminiTranscribeSetup({
            model: resolved.model,
            mode,
            ...(start.language ? { language: start.language } : {}),
            ...(start.vocabulary ? { vocabulary: start.vocabulary } : {}),
          }),
        ),
      );
    });

    sock.on("message", (raw: RawData) => {
      if (closed || finalized) return;
      let json: unknown;
      try {
        json = JSON.parse(rawDataToBuffer(raw).toString("utf8"));
      } catch {
        return;
      }
      const frame = parseGeminiLiveFrame(json);
      if (frame.error) {
        record(502, usage, "upstream_error");
        failAndClose("provider_error", voice.redactor.redact(frame.error), true);
        return;
      }
      if (frame.usage) usage = frame.usage;
      if (frame.setupComplete && !setupDone) {
        setupDone = true;
        sock.send(JSON.stringify({ realtimeInput: { activityStart: {} } }));
        for (const chunk of pendingAudio.splice(0)) sendAudioUpstream(chunk);
        pendingBytes = 0;
        sendJson(client, {
          type: "ready",
          provider: resolved.connection.id,
          model: resolved.model,
          streaming: true,
          mode,
        });
        if (stopping) onStop?.();
      }
      if (frame.interimText !== undefined) {
        lastInterim = frame.interimText;
        sendJson(client, { type: "interim", text: frame.interimText });
      }
      if (frame.hasFinal) {
        hasFinal = true;
        finalText = frame.finalText ?? "";
        if (frame.language) detectedLanguage = frame.language;
        if (stopping) finishSuccess();
      } else if (stopping && frame.turnComplete) {
        finishSuccess();
      }
    });

    sock.on("error", (cause) => {
      if (closed || finalized) return;
      voice.log.warn("voice.gemini_ws_error", classifyError(cause));
      record(502, usage, "upstream_unreachable");
      failAndClose("provider_error", "Could not connect to the live transcription provider.", true);
    });

    sock.on("close", (code, reasonBuf) => {
      if (closed || finalized) return;
      if (stopping && (hasFinal || lastInterim)) {
        finishSuccess();
        return;
      }
      const reason = voice.redactor.redact(reasonBuf.toString("utf8").slice(0, 200));
      record(502, usage, `ws_close_${code}`);
      failAndClose(
        "provider_error",
        reason ? `Live transcription disconnected: ${reason}` : "Live transcription disconnected unexpectedly.",
        true,
      );
    });
  };

  const runBatch = (
    resolved: VoiceResolvedModel,
    start: GatewayVoiceStart,
    mode: VoiceMode,
    callStarted: number,
    record: (
      status: number,
      usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number } | null,
      errorCode: string | null,
    ) => void,
  ) => {
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    onAudioChunk = (chunk) => {
      resetIdle(() => failAndClose("timeout", "Voice input timed out after 30 seconds without audio.", true));
      if (totalBytes + chunk.byteLength > VOICE_MAX_BATCH_PCM_BYTES) {
        failAndClose("audio_too_long", "Recording reached the maximum length for this transcription model.", false);
        return;
      }
      chunks.push(chunk);
      totalBytes += chunk.byteLength;
    };

    onStop = () => {
      clearTimers();
      void (async () => {
        if (totalBytes === 0) {
          record(200, null, null);
          sendJson(client, { type: "final", text: "", durationMs: Math.max(0, voice.now() - callStarted) });
          cleanup();
          if (client.readyState === WebSocket.OPEN) client.close(1000, "done");
          return;
        }
        const wav = encodeWavPcm16(concatBytes(chunks, totalBytes), VOICE_SAMPLE_RATE, VOICE_CHANNELS);
        const controller = new AbortController();
        abortBatch = controller;
        const timeout = AbortSignal.timeout(BATCH_TIMEOUT_MS);
        const signal = AbortSignal.any([controller.signal, timeout]);
        let response: Response;
        try {
          if (resolved.api === "transcriptions") {
            const base = (resolved.connection.baseUrl ?? "").replace(/\/+$/, "");
            const form = new FormData();
            form.append("file", new Blob([wav as Uint8Array<ArrayBuffer>], { type: "audio/wav" }), "voice.wav");
            form.append("model", resolved.model);
            if (start.language?.trim()) form.append("language", start.language.trim());
            const terms =
              start.vocabulary
                ?.map((t) => t.trim())
                .filter(Boolean)
                .slice(0, 100) ?? [];
            if (terms.length > 0) form.append("prompt", terms.join(", "));
            response = await voice.fetch(`${base}/audio/transcriptions`, {
              method: "POST",
              headers: resolved.key ? { authorization: `Bearer ${resolved.key}` } : undefined,
              body: form,
              redirect: "manual",
              signal,
            });
          } else {
            const wavBase64 = Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength).toString("base64");
            const payload = buildBatchAudioChatPayload({
              api: resolved.api === "responses" ? "responses" : "chat",
              model: resolved.model,
              wavBase64,
              mode,
              ...(start.language ? { language: start.language } : {}),
              ...(start.vocabulary ? { vocabulary: start.vocabulary } : {}),
            });
            const endpoint =
              resolved.api === "responses"
                ? `${resolved.chatBaseUrl}/responses`
                : `${resolved.chatBaseUrl}/chat/completions`;
            response = await voice.fetch(endpoint, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                ...(resolved.key ? { authorization: `Bearer ${resolved.key}` } : {}),
              },
              body: JSON.stringify(payload),
              redirect: "manual",
              signal,
            });
          }
        } catch (cause) {
          if (closed) return;
          const timedOut = cause instanceof Error && cause.name === "TimeoutError";
          record(timedOut ? 504 : 502, null, timedOut ? "upstream_timeout" : "upstream_unreachable");
          failAndClose(
            timedOut ? "timeout" : "provider_error",
            timedOut ? "Transcription timed out." : "Could not reach the transcription provider.",
            true,
          );
          return;
        }
        const text = await response.text().catch(() => "");
        if (closed) return;
        if (!response.ok) {
          record(response.status, null, `http_${response.status}`);
          failAndClose(
            response.status === 429 ? "rate_limited" : "provider_error",
            providerErrorMessage(text, response.status, (s) => voice.redactor.redact(s)),
            response.status === 429 || response.status >= 500,
          );
          return;
        }
        let transcript: string;
        try {
          transcript = parseBatchTranscriptResponse(
            resolved.api === "responses" ? "responses" : resolved.api === "chat" ? "chat" : "transcriptions",
            text,
          );
        } catch {
          record(502, null, "bad_response");
          failAndClose("provider_error", "The transcription provider returned an invalid response.", true);
          return;
        }
        record(response.status, null, null);
        sendJson(client, {
          type: "final",
          text: transcript,
          durationMs: Math.max(0, voice.now() - callStarted),
        });
        cleanup();
        if (client.readyState === WebSocket.OPEN) client.close(1000, "done");
      })();
    };

    resetIdle(() => failAndClose("timeout", "Voice input timed out after 30 seconds without audio.", true));
    sendJson(client, {
      type: "ready",
      provider: resolved.connection.id,
      model: resolved.model,
      streaming: false,
      mode,
    });
  };
}
