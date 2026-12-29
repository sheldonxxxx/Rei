import { filePreview } from "@rei/protocol";
import type { AttachmentRow, AttachmentService } from "../attachments/service.ts";
import type { MediaWorker } from "../media/types.ts";
import { sha256Hex, toBase64, utf8 } from "../util/encoding.ts";

export const INLINE_AUDIO_MAX_BYTES = 25 * 1024 * 1024;
/** Cumulative raw byte cap across all inline audio clips in one request (~48 MiB base64, below gateway's 64 MiB body limit). */
export const INLINE_AUDIO_MAX_TOTAL_BYTES = 36 * 1024 * 1024;
export const INLINE_AUDIO_MAX_SECONDS = 20 * 60;
export const AUDIO_TOKENS_PER_SECOND = 32;
export const UNKNOWN_AUDIO_DURATION_TOKENS = 12_000;
export const MAX_AUDIO_TRIM_ATTEMPTS = 3;

const AUDIO_MARKER_RE =
  /\[rei-audio id=([A-Za-z0-9_-]+) media=([a-z0-9.+-]+\/[a-z0-9.+-]+) bytes=(\d+)(?: duration=([0-9]+(?:\.[0-9]+)?)s)?\]/g;

export interface AudioMarker {
  id: string;
  mediaType: string;
  bytes: number;
  durationSeconds?: number;
}

export function formatAudioMarker(marker: AudioMarker): string {
  const dur =
    marker.durationSeconds !== undefined && Number.isFinite(marker.durationSeconds)
      ? ` duration=${marker.durationSeconds.toFixed(1)}s`
      : "";
  return `[rei-audio id=${marker.id} media=${marker.mediaType} bytes=${marker.bytes}${dur}]`;
}

export function extractAudioMarkers(text: string): AudioMarker[] {
  const out: AudioMarker[] = [];
  AUDIO_MARKER_RE.lastIndex = 0;
  for (const match of text.matchAll(AUDIO_MARKER_RE)) {
    const id = match[1];
    const mediaType = match[2];
    const bytes = Number(match[3]);
    const durationRaw = match[4];
    if (!id || !mediaType || !Number.isFinite(bytes)) continue;
    const durationSeconds = durationRaw !== undefined ? Number(durationRaw) : undefined;
    out.push({
      id,
      mediaType,
      bytes,
      ...(durationSeconds !== undefined && Number.isFinite(durationSeconds) ? { durationSeconds } : {}),
    });
  }
  return out;
}

/** Parses PCM/WAVE duration from a WAV header without needing ffprobe. Returns undefined for non-WAV or invalid headers. */
export function wavDurationSeconds(bytes: Uint8Array, totalBytes = bytes.byteLength): number | undefined {
  if (bytes.byteLength < 44) return undefined;
  if (
    bytes[0] !== 0x52 ||
    bytes[1] !== 0x49 ||
    bytes[2] !== 0x46 ||
    bytes[3] !== 0x46 ||
    bytes[8] !== 0x57 ||
    bytes[9] !== 0x41 ||
    bytes[10] !== 0x56 ||
    bytes[11] !== 0x45
  ) {
    return undefined;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  let byteRate = 0;
  let dataBytes: number | undefined;
  while (offset + 8 <= bytes.byteLength) {
    const id = String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === "fmt " && body + 16 <= bytes.byteLength) {
      const channels = view.getUint16(body + 2, true);
      const sampleRate = view.getUint32(body + 4, true);
      const headerByteRate = view.getUint32(body + 8, true);
      const bitsPerSample = view.getUint16(body + 14, true);
      const computed = Math.floor((sampleRate * channels * bitsPerSample) / 8);
      byteRate = headerByteRate > 0 ? headerByteRate : computed;
    } else if (id === "data") {
      const available = Math.max(0, totalBytes - body);
      dataBytes = size > 0 && size <= available ? size : available;
    }
    const advance = 8 + size + (size % 2);
    if (advance <= 8) break;
    offset += advance;
  }
  if (byteRate <= 0 || dataBytes === undefined || dataBytes < 0) return undefined;
  return dataBytes / byteRate;
}

function isAudioRow(row: AttachmentRow): boolean {
  const mime = row.media_type.toLowerCase().split(";")[0]!.trim();
  if (mime.startsWith("audio/")) return true;
  return filePreview({ name: row.name, mediaType: row.media_type }).kind === "audio";
}

/**
 * Verifies that an audio marker refers to a real audio attachment belonging to `sessionId` (or inherited/referenced by
 * it via `attachment_refs`), so untrusted text cannot smuggle arbitrary or cross-session attachment IDs.
 */
export function isAuthorizedSessionAudio(
  attachments: AttachmentService,
  sessionId: string | undefined,
  id: string,
): AttachmentRow | undefined {
  if (!sessionId) return undefined;
  if (!attachments.hasSessionRef(sessionId, id)) return undefined;
  const row = attachments.accessible(id, sessionId);
  if (!row || row.size > INLINE_AUDIO_MAX_BYTES || !isAudioRow(row)) return undefined;
  return row;
}

function collectContextMarkers(
  context: { messages: unknown },
  attachments: AttachmentService,
  sessionId: string | undefined,
): { msgIndex: number; durationSeconds?: number | undefined; row: AttachmentRow }[] {
  const markers: { msgIndex: number; durationSeconds?: number | undefined; row: AttachmentRow }[] = [];
  if (!Array.isArray(context.messages)) return markers;
  for (let msgIndex = 0; msgIndex < context.messages.length; msgIndex++) {
    const rawMsg = context.messages[msgIndex];
    if (!rawMsg || typeof rawMsg !== "object") continue;
    const msg = rawMsg as { role?: unknown; content?: unknown };
    if (msg.role !== "user" && msg.role !== "toolResult") continue;
    const texts: string[] = [];
    if (typeof msg.content === "string") {
      texts.push(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (
          part &&
          typeof part === "object" &&
          (part as { type?: unknown }).type === "text" &&
          typeof (part as { text?: unknown }).text === "string"
        ) {
          texts.push((part as { text: string }).text);
        }
      }
    }
    for (const text of texts) {
      for (const marker of extractAudioMarkers(text)) {
        const row = isAuthorizedSessionAudio(attachments, sessionId, marker.id);
        if (row) markers.push({ msgIndex, durationSeconds: marker.durationSeconds, row });
      }
    }
  }
  return markers;
}

/**
 * Returns how many oldest audio markers must be omitted so the remaining suffix stays within `maxTotalBytes`.
 * Always keeps at least the newest clip (each individual clip is already capped at `INLINE_AUDIO_MAX_BYTES`).
 */
export function audioBudgetSkip(
  markers: readonly { row: Pick<AttachmentRow, "size"> }[],
  maxTotalBytes = INLINE_AUDIO_MAX_TOTAL_BYTES,
): number {
  if (markers.length <= 1) return 0;
  let total = 0;
  for (let i = markers.length - 1; i >= 0; i--) {
    const size = markers[i]!.row.size;
    if (i < markers.length - 1 && total + size > maxTotalBytes) return i + 1;
    total += size;
  }
  return 0;
}

export function countAuthorizedAudioMarkers(
  context: { messages: unknown },
  attachments: AttachmentService,
  sessionId: string | undefined,
): number {
  return collectContextMarkers(context, attachments, sessionId).length;
}

export function estimateAudioTokens(
  context: { messages: unknown },
  attachments: AttachmentService,
  sessionId: string | undefined,
  opts?: { startIndex?: number | undefined; skipOldest?: number | undefined },
): number {
  const markers = collectContextMarkers(context, attachments, sessionId);
  const startIndex = Math.max(0, opts?.startIndex ?? 0);
  const skipOldest = Math.max(audioBudgetSkip(markers), Math.max(0, opts?.skipOldest ?? 0));
  let tokens = 0;
  for (let i = skipOldest; i < markers.length; i++) {
    const marker = markers[i]!;
    if (marker.msgIndex < startIndex) continue;
    if (marker.durationSeconds !== undefined) {
      tokens += Math.ceil(marker.durationSeconds * AUDIO_TOKENS_PER_SECOND);
    } else {
      tokens += UNKNOWN_AUDIO_DURATION_TOKENS;
    }
  }
  return tokens;
}

export function isCombinedAudioLimitError(message: string | undefined): boolean {
  if (!message) return false;
  return /(?:combined audio|total audio|audio (?:duration|length|size|input) (?:limit|exceeded)|too much audio|exceeds.*audio)/i.test(
    message,
  );
}

/**
 * Tracks monotonic oldest-first audio clip trimming per session after an explicit combined-audio-limit error from the
 * upstream, resetting automatically if compaction shrinks the active marker count.
 */
export interface AudioTrimState {
  skipped(sessionId: string | undefined, activeMarkers: number): number;
  bump(sessionId: string | undefined, activeMarkers: number, attempt: number, minSkipped?: number): boolean;
  reset(sessionId: string | undefined): void;
}

export function createAudioTrimState(): AudioTrimState {
  const state = new Map<string, { skipped: number; seenMarkers: number }>();
  return {
    skipped(sessionId, activeMarkers) {
      if (!sessionId) return 0;
      const entry = state.get(sessionId);
      if (!entry) return 0;
      if (activeMarkers < entry.seenMarkers) {
        // Compaction reduced history; reset watermark so remaining audio stays cached cleanly.
        state.delete(sessionId);
        return 0;
      }
      entry.seenMarkers = activeMarkers;
      return entry.skipped;
    },
    bump(sessionId, activeMarkers, attempt, minSkipped = 0) {
      if (!sessionId || attempt >= MAX_AUDIO_TRIM_ATTEMPTS || activeMarkers === 0) return false;
      const current = Math.max(state.get(sessionId)?.skipped ?? 0, minSkipped);
      if (current >= activeMarkers) return false;
      state.set(sessionId, { skipped: current + 1, seenMarkers: activeMarkers });
      return true;
    },
    reset(sessionId) {
      if (sessionId) state.delete(sessionId);
    },
  };
}

function encodeBase64Bytes(bytes: Uint8Array): string {
  return toBase64(bytes);
}

function normalizeAudioMime(raw: string, fileName: string): string {
  const base = raw.toLowerCase().split(";")[0]!.trim();
  if (base === "audio/x-wav" || base === "audio/wave" || base === "audio/vnd.wave") return "audio/wav";
  if (base === "audio/mp3") return "audio/mpeg";
  if (base === "audio/x-m4a") return "audio/mp4";
  if (base === "audio/vorbis") return "audio/ogg";
  if (base && base !== "application/octet-stream") return base;
  return filePreview({ name: fileName, mediaType: raw }).mediaType;
}

const RESPONSES_AUDIO_MIMES = new Set(["audio/wav", "audio/mpeg", "audio/mp4", "audio/ogg", "audio/webm"]);
const COMPLETIONS_AUDIO_FORMATS: Record<string, "wav" | "mp3"> = {
  "audio/wav": "wav",
  "audio/mpeg": "mp3",
};

interface ResolvedAudioClip {
  base64: string;
  mimeType: string;
  completionsFormat?: "wav" | "mp3";
}

async function loadAudioClip(
  attachments: AttachmentService,
  row: AttachmentRow,
  api: string | undefined,
  media?: MediaWorker,
): Promise<ResolvedAudioClip | undefined> {
  const mime = normalizeAudioMime(row.media_type, row.name);
  if (api === "openai-completions") {
    const directFormat = COMPLETIONS_AUDIO_FORMATS[mime];
    if (directFormat) {
      const raw = await attachments.bytes(row, INLINE_AUDIO_MAX_BYTES).catch(() => undefined);
      if (!raw) return undefined;
      return { base64: encodeBase64Bytes(raw), mimeType: mime, completionsFormat: directFormat };
    }
    if (!media) return undefined;
    const transcoded = await media.transcodeAudioAttachment(attachments, row, "mp3").catch(() => undefined);
    if (!transcoded) return undefined;
    return {
      base64: encodeBase64Bytes(transcoded.bytes),
      mimeType: transcoded.mediaType,
      completionsFormat: "mp3",
    };
  }
  if (RESPONSES_AUDIO_MIMES.has(mime)) {
    const raw = await attachments.bytes(row, INLINE_AUDIO_MAX_BYTES).catch(() => undefined);
    if (!raw) return undefined;
    return { base64: encodeBase64Bytes(raw), mimeType: mime };
  }
  if (!media) return undefined;
  const transcoded = await media.transcodeAudioAttachment(attachments, row, "mp3").catch(() => undefined);
  if (!transcoded) return undefined;
  return { base64: encodeBase64Bytes(transcoded.bytes), mimeType: transcoded.mediaType };
}

interface TextCandidate {
  id: string;
  row: AttachmentRow;
}

function authorizedMarkersInText(text: string, attachments: AttachmentService, sessionId: string): TextCandidate[] {
  const out: TextCandidate[] = [];
  for (const marker of extractAudioMarkers(text)) {
    const row = isAuthorizedSessionAudio(attachments, sessionId, marker.id);
    if (row) out.push({ id: marker.id, row });
  }
  return out;
}

function extractTextFromPart(part: unknown): string {
  if (typeof part === "string") return part;
  if (!part || typeof part !== "object") return "";
  const rec = part as { type?: unknown; text?: unknown };
  return (rec.type === "input_text" || rec.type === "text") && typeof rec.text === "string" ? rec.text : "";
}

/**
 * Deterministically injects `input_audio` blocks into an outbound Responses or Chat Completions payload right before
 * `step.capture` and HTTP dispatch. Earlier turns stay byte-identical so provider prompt caching hits maximally.
 */
export async function injectAudioInput(
  payload: unknown,
  opts: {
    api: string | undefined;
    sessionId: string | undefined;
    attachments: AttachmentService;
    media?: MediaWorker | undefined;
    trimOldest?: number | undefined;
  },
): Promise<{ payload: unknown; injectedCount: number }> {
  const { api, sessionId, attachments, media } = opts;
  if (!sessionId || !payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { payload, injectedCount: 0 };
  }
  if (api !== "openai-responses" && api !== "openai-completions") {
    return { payload, injectedCount: 0 };
  }
  const p = payload as Record<string, unknown>;
  const listKey = api === "openai-responses" ? "input" : "messages";
  const items = Array.isArray(p[listKey]) ? (p[listKey] as unknown[]) : undefined;
  if (!items) return { payload, injectedCount: 0 };

  // First pass: gather all authorized markers in chronological order so `trimOldest` skips deterministically.
  const allMarkers: TextCandidate[] = [];
  const collectItemText = (item: unknown) => {
    if (!item || typeof item !== "object") return;
    const rec = item as Record<string, unknown>;
    if (api === "openai-responses") {
      if (rec.role === "user") {
        if (typeof rec.content === "string")
          allMarkers.push(...authorizedMarkersInText(rec.content, attachments, sessionId));
        else if (Array.isArray(rec.content)) {
          for (const part of rec.content) {
            const text = extractTextFromPart(part);
            if (text) allMarkers.push(...authorizedMarkersInText(text, attachments, sessionId));
          }
        }
      } else if (rec.type === "function_call_output" || rec.type === "custom_tool_call_output") {
        if (typeof rec.output === "string")
          allMarkers.push(...authorizedMarkersInText(rec.output, attachments, sessionId));
        else if (Array.isArray(rec.output)) {
          for (const part of rec.output) {
            const text = extractTextFromPart(part);
            if (text) allMarkers.push(...authorizedMarkersInText(text, attachments, sessionId));
          }
        }
      }
      return;
    }
    if (rec.role === "user" || rec.role === "tool") {
      if (typeof rec.content === "string")
        allMarkers.push(...authorizedMarkersInText(rec.content, attachments, sessionId));
      else if (Array.isArray(rec.content)) {
        for (const part of rec.content) {
          const text = extractTextFromPart(part);
          if (text) allMarkers.push(...authorizedMarkersInText(text, attachments, sessionId));
        }
      }
    }
  };
  for (const item of items) collectItemText(item);
  if (allMarkers.length === 0) return { payload, injectedCount: 0 };

  const skip = Math.max(audioBudgetSkip(allMarkers), Math.max(0, opts.trimOldest ?? 0));
  if (skip >= allMarkers.length) return { payload, injectedCount: 0 };

  // Preload clips per unique attachment id so duplicate references reuse one read/transcode.
  const clipCache = new Map<string, ResolvedAudioClip | undefined>();
  const getClip = async (row: AttachmentRow): Promise<ResolvedAudioClip | undefined> => {
    if (clipCache.has(row.id)) return clipCache.get(row.id);
    const clip = await loadAudioClip(attachments, row, api, media);
    clipCache.set(row.id, clip);
    return clip;
  };

  let cursor = 0;
  let injectedCount = 0;
  const takeClipsForText = async (text: string): Promise<ResolvedAudioClip[]> => {
    const found = authorizedMarkersInText(text, attachments, sessionId);
    const clips: ResolvedAudioClip[] = [];
    for (const candidate of found) {
      const idx = cursor++;
      if (idx < skip) continue;
      const clip = await getClip(candidate.row);
      if (clip) {
        clips.push(clip);
        injectedCount++;
      }
    }
    return clips;
  };

  if (api === "openai-responses") {
    const nextItems: unknown[] = [];
    for (const item of items) {
      if (!item || typeof item !== "object") {
        nextItems.push(item);
        continue;
      }
      const rec = item as Record<string, unknown>;
      if (rec.role === "user") {
        if (typeof rec.content === "string") {
          const clips = await takeClipsForText(rec.content);
          if (clips.length > 0) {
            nextItems.push({
              ...rec,
              content: [
                { type: "input_text", text: rec.content },
                ...clips.map((c) => ({ type: "input_audio", audio_url: `data:${c.mimeType};base64,${c.base64}` })),
              ],
            });
          } else {
            nextItems.push(item);
          }
        } else if (Array.isArray(rec.content)) {
          const nextContent: unknown[] = [];
          let changed = false;
          for (const part of rec.content) {
            nextContent.push(part);
            const text = extractTextFromPart(part);
            if (!text) continue;
            const clips = await takeClipsForText(text);
            if (clips.length > 0) {
              changed = true;
              for (const c of clips) {
                nextContent.push({ type: "input_audio", audio_url: `data:${c.mimeType};base64,${c.base64}` });
              }
            }
          }
          nextItems.push(changed ? { ...rec, content: nextContent } : item);
        } else {
          nextItems.push(item);
        }
        continue;
      }
      if (rec.type === "function_call_output" || rec.type === "custom_tool_call_output") {
        if (typeof rec.output === "string") {
          const clips = await takeClipsForText(rec.output);
          if (clips.length > 0) {
            nextItems.push({
              ...rec,
              output: [
                { type: "input_text", text: rec.output },
                ...clips.map((c) => ({ type: "input_audio", audio_url: `data:${c.mimeType};base64,${c.base64}` })),
              ],
            });
          } else {
            nextItems.push(item);
          }
        } else if (Array.isArray(rec.output)) {
          const nextOutput: unknown[] = [];
          let changed = false;
          for (const part of rec.output) {
            nextOutput.push(part);
            const text = extractTextFromPart(part);
            if (!text) continue;
            const clips = await takeClipsForText(text);
            if (clips.length > 0) {
              changed = true;
              for (const c of clips) {
                nextOutput.push({ type: "input_audio", audio_url: `data:${c.mimeType};base64,${c.base64}` });
              }
            }
          }
          nextItems.push(changed ? { ...rec, output: nextOutput } : item);
        } else {
          nextItems.push(item);
        }
        continue;
      }
      nextItems.push(item);
    }
    return injectedCount > 0 ? { payload: { ...p, input: nextItems }, injectedCount } : { payload, injectedCount: 0 };
  }

  // Chat Completions (`openai-completions`): user messages inline `input_audio`; tool-result audio goes into one
  // deterministic `role: "user"` message immediately after each contiguous run of `role: "tool"` messages.
  const nextMessages: unknown[] = [];
  let pendingToolClips: ResolvedAudioClip[] = [];
  const flushToolClips = () => {
    if (pendingToolClips.length === 0) return;
    nextMessages.push({
      role: "user",
      content: [
        { type: "text", text: "Audio from the preceding tool result(s):" },
        ...pendingToolClips.map((c) => ({
          type: "input_audio",
          input_audio: { data: c.base64, format: c.completionsFormat ?? "mp3" },
        })),
      ],
    });
    pendingToolClips = [];
  };
  for (const item of items) {
    if (!item || typeof item !== "object") {
      flushToolClips();
      nextMessages.push(item);
      continue;
    }
    const rec = item as Record<string, unknown>;
    if (rec.role === "tool") {
      if (typeof rec.content === "string") {
        pendingToolClips.push(...(await takeClipsForText(rec.content)));
      } else if (Array.isArray(rec.content)) {
        for (const part of rec.content) {
          const text = extractTextFromPart(part);
          if (text) pendingToolClips.push(...(await takeClipsForText(text)));
        }
      }
      nextMessages.push(item);
      continue;
    }
    flushToolClips();
    if (rec.role === "user") {
      if (typeof rec.content === "string") {
        const clips = await takeClipsForText(rec.content);
        if (clips.length > 0) {
          nextMessages.push({
            ...rec,
            content: [
              { type: "text", text: rec.content },
              ...clips.map((c) => ({
                type: "input_audio",
                input_audio: { data: c.base64, format: c.completionsFormat ?? "mp3" },
              })),
            ],
          });
        } else {
          nextMessages.push(item);
        }
      } else if (Array.isArray(rec.content)) {
        const nextContent: unknown[] = [];
        let changed = false;
        for (const part of rec.content) {
          nextContent.push(part);
          const text = extractTextFromPart(part);
          if (!text) continue;
          const clips = await takeClipsForText(text);
          if (clips.length > 0) {
            changed = true;
            for (const c of clips) {
              nextContent.push({
                type: "input_audio",
                input_audio: { data: c.base64, format: c.completionsFormat ?? "mp3" },
              });
            }
          }
        }
        nextMessages.push(changed ? { ...rec, content: nextContent } : item);
      } else {
        nextMessages.push(item);
      }
      continue;
    }
    nextMessages.push(item);
  }
  flushToolClips();
  return injectedCount > 0
    ? { payload: { ...p, messages: nextMessages }, injectedCount }
    : { payload, injectedCount: 0 };
}

function base64DecodedLength(b64: string): number {
  const len = b64.length;
  if (len === 0) return 0;
  let padding = 0;
  if (b64.endsWith("==")) padding = 2;
  else if (b64.endsWith("=")) padding = 1;
  return Math.max(0, Math.floor((len * 3) / 4) - padding);
}

async function stubAudioData(mimeType: string, base64: string): Promise<string> {
  const digest = (await sha256Hex(utf8(base64))).slice(0, 16);
  return `data:${mimeType};omitted-base64;sha256=${digest};bytes=${base64DecodedLength(base64)}`;
}

async function redactContentArray(parts: unknown[]): Promise<{ changed: boolean; parts: unknown[] }> {
  let changed = false;
  const out: unknown[] = [];
  for (const part of parts) {
    if (!part || typeof part !== "object") {
      out.push(part);
      continue;
    }
    const rec = part as Record<string, unknown>;
    if (rec.type === "input_audio" && typeof rec.audio_url === "string" && rec.audio_url.startsWith("data:")) {
      const comma = rec.audio_url.indexOf(",");
      const header = comma >= 0 ? rec.audio_url.slice(5, comma) : "audio/mpeg";
      const mime = header.split(";")[0] || "audio/mpeg";
      const b64 = comma >= 0 ? rec.audio_url.slice(comma + 1) : "";
      changed = true;
      out.push({ ...rec, audio_url: await stubAudioData(mime, b64) });
      continue;
    }
    if (
      rec.type === "input_audio" &&
      rec.input_audio &&
      typeof rec.input_audio === "object" &&
      typeof (rec.input_audio as { data?: unknown }).data === "string"
    ) {
      const ia = rec.input_audio as { data: string; format?: string };
      const mime = ia.format === "wav" ? "audio/wav" : "audio/mpeg";
      changed = true;
      out.push({ ...rec, input_audio: { ...ia, data: await stubAudioData(mime, ia.data) } });
      continue;
    }
    out.push(part);
  }
  return { changed, parts: changed ? out : parts };
}

/**
 * Replaces raw base64 audio payloads inside a captured request before writing to `#traceBlobs` so repeated multi-turn
 * audio replay does not bloat trace storage.
 */
export async function redactAudioForTrace(payload: unknown): Promise<unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const p = payload as Record<string, unknown>;
  const listKey = Array.isArray(p.input) ? "input" : Array.isArray(p.messages) ? "messages" : undefined;
  if (!listKey) return payload;
  const items = p[listKey] as unknown[];
  let anyChanged = false;
  const nextItems: unknown[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") {
      nextItems.push(item);
      continue;
    }
    const rec = item as Record<string, unknown>;
    let itemChanged = false;
    let next = rec;
    if (Array.isArray(rec.content)) {
      const res = await redactContentArray(rec.content);
      if (res.changed) {
        itemChanged = true;
        next = { ...next, content: res.parts };
      }
    }
    if (Array.isArray(rec.output)) {
      const res = await redactContentArray(rec.output);
      if (res.changed) {
        itemChanged = true;
        next = { ...next, output: res.parts };
      }
    }
    if (itemChanged) anyChanged = true;
    nextItems.push(itemChanged ? next : item);
  }
  return anyChanged ? { ...p, [listKey]: nextItems } : payload;
}
