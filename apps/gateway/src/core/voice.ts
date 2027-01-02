// Pure helpers for voice transcription (live Gemini BidiGenerateContent + batch fallback). Web APIs only, so this
// module stays free of Node adapters (`.dependency-cruiser.cjs`).
import type { VoiceMode, VoiceModelApi } from "@rei/protocol";
import { GEMINI_BASE_URL } from "@rei/protocol";

export const VOICE_SAMPLE_RATE = 16_000;
export const VOICE_CHANNELS = 1;
/** Maximum duration of a single Gemini live transcription session (10 minutes). */
export const VOICE_MAX_LIVE_MS = 10 * 60 * 1000;
/** Idle timeout with no audio frames received from client (30 seconds). */
export const VOICE_IDLE_MS = 30_000;
/** Maximum wait after client `stop` for upstream final transcript (15 seconds). */
export const VOICE_FINAL_TIMEOUT_MS = 15_000;
/** Maximum PCM bytes buffered for batch fallback (~5.5 minutes of 16 kHz mono Int16). */
export const VOICE_MAX_BATCH_PCM_BYTES = 10 * 1024 * 1024;

/** Encodes raw 16-bit signed little-endian mono PCM into a standard 44-byte RIFF/WAVE buffer. */
export function encodeWavPcm16(pcm: Uint8Array, sampleRate = VOICE_SAMPLE_RATE, channels = VOICE_CHANNELS): Uint8Array {
  const bytesPerSample = 2;
  const blockAlign = channels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = pcm.byteLength;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(36, "data");
  view.setUint32(40, dataSize, true);
  new Uint8Array(buffer, 44).set(pcm);
  return new Uint8Array(buffer);
}

/**
 * Converts a Gemini HTTP base URL (e.g. `https://generativelanguage.googleapis.com/v1beta`) to the `v1beta`
 * `BidiGenerateContent` WebSocket endpoint at the origin root.
 */
export function geminiLiveWsUrl(baseUrl?: string): string {
  const parsed = new URL(baseUrl ?? GEMINI_BASE_URL);
  const protocol = parsed.protocol === "http:" ? "ws:" : "wss:";
  return `${protocol}//${parsed.host}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`;
}

/** Builds the initial `setup` message for Gemini `gemini-transcribe-live-1` with Manual VAD. */
export function buildGeminiTranscribeSetup(opts: {
  model: string;
  mode: VoiceMode;
  language?: string;
  vocabulary?: string[];
}) {
  const model = opts.model.startsWith("models/") ? opts.model : `models/${opts.model}`;
  const languageCodes = opts.language?.trim() ? [opts.language.trim()] : [];
  const customVocabulary =
    opts.vocabulary
      ?.map((t) => t.trim())
      .filter(Boolean)
      .slice(0, 1000) ?? [];
  return {
    setup: {
      model,
      generationConfig: {
        responseModalities: ["TEXT"],
      },
      realtimeInputConfig: {
        automaticActivityDetection: {
          disabled: true,
        },
      },
      inputAudioTranscription: {
        mode: opts.mode === "smart" ? "SMART" : "VERBATIM",
        languageCodes,
        ...(customVocabulary.length > 0 ? { customVocabulary } : {}),
      },
    },
  };
}

export interface ParsedGeminiLiveFrame {
  setupComplete: boolean;
  interimText?: string;
  hasFinal: boolean;
  finalText?: string;
  language?: string;
  turnComplete: boolean;
  usage?: { inputTokens: number; outputTokens: number; cachedInputTokens: number };
  error?: string;
}

/** Parses one JSON message received from Gemini's `BidiGenerateContent` WebSocket. */
export function parseGeminiLiveFrame(raw: unknown): ParsedGeminiLiveFrame {
  const empty: ParsedGeminiLiveFrame = { setupComplete: false, hasFinal: false, turnComplete: false };
  if (!raw || typeof raw !== "object") return empty;
  const msg = raw as {
    setupComplete?: unknown;
    error?: { message?: unknown };
    serverContent?: {
      interimInputTranscription?: { text?: unknown };
      inputTranscription?: { text?: unknown; languageCode?: unknown };
      turnComplete?: unknown;
      generationComplete?: unknown;
    };
    usageMetadata?: {
      promptTokenCount?: unknown;
      candidatesTokenCount?: unknown;
      responseTokenCount?: unknown;
      cachedContentTokenCount?: unknown;
    };
  };
  const out: ParsedGeminiLiveFrame = {
    setupComplete: msg.setupComplete !== undefined,
    hasFinal: false,
    turnComplete: msg.serverContent?.turnComplete === true || msg.serverContent?.generationComplete === true,
  };
  if (typeof msg.error?.message === "string" && msg.error.message.trim()) {
    out.error = msg.error.message.trim().slice(0, 300);
  }
  const interim = msg.serverContent?.interimInputTranscription;
  if (interim && typeof interim.text === "string") {
    out.interimText = interim.text;
  }
  const final = msg.serverContent?.inputTranscription;
  if (final && typeof final === "object") {
    out.hasFinal = true;
    // Empty/unset text after a command (e.g. "Delete everything") means empty string.
    out.finalText = typeof final.text === "string" ? final.text : "";
    if (typeof final.languageCode === "string" && final.languageCode.trim()) {
      out.language = final.languageCode.trim();
    }
  }
  const usage = msg.usageMetadata;
  if (usage && typeof usage === "object") {
    const inputTokens = typeof usage.promptTokenCount === "number" ? usage.promptTokenCount : 0;
    const outputTokens =
      typeof usage.candidatesTokenCount === "number"
        ? usage.candidatesTokenCount
        : typeof usage.responseTokenCount === "number"
          ? usage.responseTokenCount
          : 0;
    const cachedInputTokens = typeof usage.cachedContentTokenCount === "number" ? usage.cachedContentTokenCount : 0;
    if (inputTokens > 0 || outputTokens > 0 || cachedInputTokens > 0) {
      out.usage = { inputTokens, outputTokens, cachedInputTokens };
    }
  }
  return out;
}

function batchTranscriptionPrompt(mode: VoiceMode, language?: string, vocabulary?: string[]): string {
  const parts: string[] = [
    mode === "smart"
      ? "Transcribe this audio accurately. Remove filler words (um, uh, like), resolve inline self-corrections, and apply clean punctuation, capitalization, and formatting."
      : "Transcribe this audio verbatim word-for-word, keeping punctuation natural.",
  ];
  if (language?.trim()) parts.push(`Primary language hint: ${language.trim()}.`);
  const terms =
    vocabulary
      ?.map((t) => t.trim())
      .filter(Boolean)
      .slice(0, 100) ?? [];
  if (terms.length > 0) parts.push(`Vocabulary hints: ${terms.join(", ")}.`);
  parts.push("Return only the transcript text, with no commentary or quotes.");
  return parts.join(" ");
}

/** Builds a Chat Completions or Responses API request body carrying base64 WAV audio. */
export function buildBatchAudioChatPayload(opts: {
  api: "chat" | "responses";
  model: string;
  wavBase64: string;
  mode: VoiceMode;
  language?: string;
  vocabulary?: string[];
}) {
  const prompt = batchTranscriptionPrompt(opts.mode, opts.language, opts.vocabulary);
  if (opts.api === "responses") {
    return {
      model: opts.model,
      store: false,
      input: [
        {
          role: "user",
          content: [
            { type: "input_text", text: prompt },
            { type: "input_audio", audio_url: `data:audio/wav;base64,${opts.wavBase64}` },
          ],
        },
      ],
    };
  }
  return {
    model: opts.model,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: prompt },
          { type: "input_audio", input_audio: { data: opts.wavBase64, format: "wav" } },
        ],
      },
    ],
  };
}

/** Parses transcript text returned by a batch transcription, Chat Completions, or Responses endpoint. */
export function parseBatchTranscriptResponse(api: Exclude<VoiceModelApi, "gemini-live">, text: string): string {
  const parsed = JSON.parse(text) as {
    text?: unknown;
    output_text?: unknown;
    output?: { type?: unknown; content?: { type?: unknown; text?: unknown }[] }[];
    choices?: { message?: { content?: unknown } }[];
  };
  if (api === "transcriptions") {
    if (typeof parsed.text !== "string") throw new Error("Transcription response did not include text.");
    return parsed.text.trim();
  }
  if (api === "responses") {
    if (typeof parsed.output_text === "string") return parsed.output_text.trim();
    if (!Array.isArray(parsed.output)) throw new Error("Responses answer did not include transcript text.");
    return parsed.output
      .filter((item) => item?.type === "message")
      .flatMap((item) => (Array.isArray(item.content) ? item.content : []))
      .filter((part) => part?.type === "output_text" && typeof part.text === "string")
      .map((part) => part.text as string)
      .join("")
      .trim();
  }
  const content = parsed.choices?.[0]?.message?.content;
  if (typeof content !== "string") throw new Error("Chat response did not include transcript text.");
  return content.trim();
}
