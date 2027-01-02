// Voice transcription WebSocket client and React hook (`useVoiceDictation`) for the Composer.
import type { VoiceClientMessage, VoiceServerMessage } from "@rei/protocol";
import { VOICE_CLOSE_DENIED } from "@rei/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { type MicCaptureHandle, startMicCapture } from "../lib/voiceCapture.ts";

export type VoiceDictationStatus = "idle" | "connecting" | "listening" | "finalizing";

export interface VoiceDictationError {
  message: string;
  keepablePreview?: string;
}

export interface VoiceSocketLike {
  readyState: number;
  binaryType: string;
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  onerror: ((ev: Event) => void) | null;
  send(data: string | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
}

export type OpenVoiceSocket = (url: string) => VoiceSocketLike;
export type StartCaptureFn = typeof startMicCapture;

const WS_OPEN = 1;
const SOFT_LIMIT_MS = 9 * 60_000 + 30_000;
const HARD_LIMIT_MS = 10 * 60_000;

export function voiceUrl(loc: Pick<Location, "protocol" | "host"> = window.location): string {
  return `${loc.protocol === "https:" ? "wss:" : "ws:"}//${loc.host}/api/voice/transcribe`;
}

export function formatVoiceElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/** Inserts dictated text cleanly into an existing draft with smart boundary spaces. */
export function spliceVoiceText(draft: string, start: number, end: number, spoken: string): string {
  const trimmed = spoken.trim();
  if (!trimmed) return "";
  const before = draft.slice(0, start);
  const after = draft.slice(end);
  const needLead = before.length > 0 && !/\s$/.test(before);
  const needTrail = after.length > 0 && !/^\s/.test(after);
  return `${needLead ? " " : ""}${trimmed}${needTrail ? " " : ""}`;
}

export interface UseVoiceDictationOptions {
  sessionId?: string | undefined;
  onFinal: (text: string) => void;
  onNotice?: (message: string) => void;
  openSocket?: OpenVoiceSocket;
  startCapture?: StartCaptureFn;
}

export function useVoiceDictation({
  sessionId,
  onFinal,
  onNotice,
  openSocket = (u) => new WebSocket(u) as unknown as VoiceSocketLike,
  startCapture = startMicCapture,
}: UseVoiceDictationOptions) {
  const [status, setStatus] = useState<VoiceDictationStatus>("idle");
  const [streaming, setStreaming] = useState(true);
  const [interimText, setInterimText] = useState("");
  const [level, setLevel] = useState(0);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [error, setError] = useState<VoiceDictationError | null>(null);

  const statusRef = useRef<VoiceDictationStatus>("idle");
  statusRef.current = status;
  const interimRef = useRef("");
  interimRef.current = interimText;
  const onFinalRef = useRef(onFinal);
  onFinalRef.current = onFinal;
  const onNoticeRef = useRef(onNotice);
  onNoticeRef.current = onNotice;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;

  const wsRef = useRef<VoiceSocketLike | null>(null);
  const micRef = useRef<MicCaptureHandle | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const startedAtRef = useRef(0);
  const softWarnedRef = useRef(false);
  const readyRef = useRef(false);
  const pendingChunksRef = useRef<ArrayBuffer[]>([]);
  const mountedRef = useRef(true);
  const attemptRef = useRef(0);

  const stopMic = useCallback(() => {
    micRef.current?.stop();
    micRef.current = null;
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    setLevel(0);
  }, []);

  const closeSocket = useCallback((sendCancel: boolean) => {
    const ws = wsRef.current;
    wsRef.current = null;
    if (!ws) return;
    if (sendCancel && ws.readyState === WS_OPEN) {
      try {
        const msg: VoiceClientMessage = { type: "cancel" };
        ws.send(JSON.stringify(msg));
      } catch {
        // closing anyway
      }
    }
    try {
      ws.close(1000, sendCancel ? "cancelled" : "done");
    } catch {
      // already closed
    }
  }, []);

  const resetToIdle = useCallback(
    (sendCancel: boolean) => {
      attemptRef.current += 1;
      stopMic();
      closeSocket(sendCancel);
      readyRef.current = false;
      pendingChunksRef.current = [];
      if (mountedRef.current) {
        setStatus("idle");
        interimRef.current = "";
        setInterimText("");
        setElapsedMs(0);
      }
    },
    [closeSocket, stopMic],
  );

  const stop = useCallback(() => {
    if (statusRef.current !== "listening" && statusRef.current !== "connecting") return;
    stopMic();
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WS_OPEN) {
      const preview = interimRef.current.trim();
      resetToIdle(false);
      if (preview && mountedRef.current) {
        setError({ message: "Connection closed before finalizing.", keepablePreview: preview });
      }
      return;
    }
    setStatus("finalizing");
    try {
      const msg: VoiceClientMessage = { type: "stop" };
      ws.send(JSON.stringify(msg));
    } catch {
      const preview = interimRef.current.trim();
      resetToIdle(false);
      if (mountedRef.current) {
        setError({
          message: "Could not finish dictation.",
          ...(preview ? { keepablePreview: preview } : {}),
        });
      }
    }
  }, [resetToIdle, stopMic]);

  const stopRef = useRef(stop);
  stopRef.current = stop;

  const cancel = useCallback(() => {
    setError(null);
    resetToIdle(true);
  }, [resetToIdle]);

  const start = useCallback(async () => {
    if (statusRef.current !== "idle") return;
    const myAttempt = ++attemptRef.current;
    setError(null);
    interimRef.current = "";
    setInterimText("");
    setElapsedMs(0);
    setStreaming(true);
    softWarnedRef.current = false;
    readyRef.current = false;
    pendingChunksRef.current = [];
    setStatus("connecting");

    let mic: MicCaptureHandle;
    try {
      mic = await startCapture({
        onChunk: (pcm) => {
          if (attemptRef.current !== myAttempt) return;
          const ws = wsRef.current;
          if (readyRef.current && ws && ws.readyState === WS_OPEN) {
            ws.send(pcm);
          } else if (pendingChunksRef.current.length < 200) {
            pendingChunksRef.current.push(pcm);
          }
        },
        onLevel: (next) => {
          if (attemptRef.current === myAttempt && mountedRef.current) setLevel(next);
        },
      });
    } catch (cause) {
      if (attemptRef.current !== myAttempt || !mountedRef.current) return;
      setStatus("idle");
      setError({ message: cause instanceof Error ? cause.message : "Could not access microphone." });
      return;
    }

    if (attemptRef.current !== myAttempt || !mountedRef.current) {
      mic.stop();
      return;
    }
    micRef.current = mic;

    let ws: VoiceSocketLike;
    try {
      ws = openSocket(voiceUrl());
    } catch {
      stopMic();
      setStatus("idle");
      setError({ message: "Could not open the voice transcription connection." });
      return;
    }
    ws.binaryType = "arraybuffer";
    wsRef.current = ws;

    let finished = false;
    const handleFailure = (message: string) => {
      if (finished || attemptRef.current !== myAttempt) return;
      finished = true;
      const preview = interimRef.current.trim();
      resetToIdle(false);
      if (mountedRef.current) {
        setError({ message, ...(preview ? { keepablePreview: preview } : {}) });
      }
    };

    ws.onopen = () => {
      if (attemptRef.current !== myAttempt || ws.readyState !== WS_OPEN) return;
      const startMsg: VoiceClientMessage = {
        type: "start",
        sampleRate: 16_000,
        channels: 1,
        encoding: "pcm_s16le",
        ...(sessionIdRef.current ? { sessionId: sessionIdRef.current } : {}),
      };
      ws.send(JSON.stringify(startMsg));
    };

    ws.onmessage = (ev) => {
      if (attemptRef.current !== myAttempt || typeof ev.data !== "string") return;
      let msg: VoiceServerMessage;
      try {
        msg = JSON.parse(ev.data) as VoiceServerMessage;
      } catch {
        return;
      }
      if (msg.type === "ready") {
        readyRef.current = true;
        setStreaming(msg.streaming);
        setStatus("listening");
        startedAtRef.current = Date.now();
        // Flush any PCM captured before `ready` arrived, exactly once.
        for (const buf of pendingChunksRef.current.splice(0)) {
          if (ws.readyState === WS_OPEN) ws.send(buf);
        }
        timerRef.current = setInterval(() => {
          if (!mountedRef.current || attemptRef.current !== myAttempt) return;
          const elapsed = Date.now() - startedAtRef.current;
          setElapsedMs(elapsed);
          if (elapsed >= SOFT_LIMIT_MS && !softWarnedRef.current) {
            softWarnedRef.current = true;
            onNoticeRef.current?.("30 seconds left for this voice clip.");
          }
          if (elapsed >= HARD_LIMIT_MS) {
            stopRef.current();
          }
        }, 250);
        return;
      }
      if (msg.type === "interim") {
        interimRef.current = msg.text;
        setInterimText(msg.text);
        return;
      }
      if (msg.type === "final") {
        finished = true;
        const text = msg.text;
        resetToIdle(false);
        if (mountedRef.current && text.trim()) onFinalRef.current(text);
        return;
      }
      if (msg.type === "error") {
        handleFailure(msg.message);
      }
    };

    ws.onerror = () => {
      handleFailure("Voice transcription connection failed.");
    };

    ws.onclose = (ev) => {
      if (finished || attemptRef.current !== myAttempt) return;
      if (ev.code === VOICE_CLOSE_DENIED) {
        handleFailure("Sign in again to use voice input.");
      } else {
        handleFailure("Voice transcription stopped unexpectedly.");
      }
    };
  }, [openSocket, resetToIdle, startCapture, stopMic]);

  const keepPreview = useCallback(() => {
    const preview = error?.keepablePreview?.trim();
    setError(null);
    if (preview) onFinalRef.current(preview);
  }, [error]);

  const clearError = useCallback(() => setError(null), []);

  // Stop the microphone immediately if the user switches chats or leaves the composer.
  const prevSession = useRef(sessionId);
  useEffect(() => {
    if (prevSession.current !== sessionId && statusRef.current !== "idle") {
      resetToIdle(true);
    }
    prevSession.current = sessionId;
  }, [resetToIdle, sessionId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopMic();
      closeSocket(true);
    };
  }, [closeSocket, stopMic]);

  return {
    status,
    active: status !== "idle",
    streaming,
    interimText,
    level,
    elapsedMs,
    error,
    start,
    stop,
    cancel,
    keepPreview,
    clearError,
  };
}
