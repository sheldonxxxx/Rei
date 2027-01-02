// Voice input settings (Settings → Providers → Transcription → Voice input): saved in the meta table like image
// settings; the available models come from the gateway (or a synthetic faux model in faux mode).
import type { VoiceMode, VoiceModel } from "@rei/protocol";
import { VOICE_MODES } from "@rei/protocol";

const VOICE_MODEL_KEY = "voice.model";
const VOICE_MODE_KEY = "voice.mode";
const VOICE_LANGUAGE_KEY = "voice.language";
const VOICE_VOCABULARY_KEY = "voice.vocabulary";
const VOICE_AUTO_SEND_KEY = "voice.auto_send";

export const FAUX_VOICE_MODEL: VoiceModel = {
  id: "faux/voice-live",
  provider: "faux",
  providerName: "Faux",
  model: "voice-live",
  api: "gemini-live",
  streaming: true,
  supportsSmart: true,
};

interface MetaStore {
  metaGet(key: string): string | undefined;
  metaSet(key: string, value: string | null): void;
}

export interface SavedVoiceSettings {
  voiceModel: string | null;
  mode: VoiceMode;
  language: string;
  vocabulary: string[];
  autoSend: boolean;
}

/** A voice model id as Settings stores it: `<provider>/<model>`, no spaces. */
export function isVoiceModelId(value: string): boolean {
  return /^[a-z0-9][a-z0-9_-]{0,39}\/[^\s/][^\s]{0,99}$/.test(value);
}

export function cleanVocabulary(raw: unknown, maxItems = 200): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim().slice(0, 64);
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function readVoiceSettings(store: MetaStore): SavedVoiceSettings {
  const rawMode = store.metaGet(VOICE_MODE_KEY);
  const mode: VoiceMode =
    typeof rawMode === "string" && (VOICE_MODES as readonly string[]).includes(rawMode)
      ? (rawMode as VoiceMode)
      : "smart";
  let vocabulary: string[] = [];
  try {
    vocabulary = cleanVocabulary(JSON.parse(store.metaGet(VOICE_VOCABULARY_KEY) ?? "[]"));
  } catch {
    // damaged value means empty glossary
  }
  return {
    voiceModel: store.metaGet(VOICE_MODEL_KEY) ?? null,
    mode,
    language: (store.metaGet(VOICE_LANGUAGE_KEY) ?? "").trim().slice(0, 32),
    vocabulary,
    autoSend: store.metaGet(VOICE_AUTO_SEND_KEY) === "1",
  };
}

export function writeVoiceSettings(store: MetaStore, patch: Partial<SavedVoiceSettings>): void {
  if (patch.voiceModel !== undefined) store.metaSet(VOICE_MODEL_KEY, patch.voiceModel);
  if (patch.mode !== undefined) {
    const mode: VoiceMode = (VOICE_MODES as readonly string[]).includes(patch.mode) ? patch.mode : "smart";
    store.metaSet(VOICE_MODE_KEY, mode);
  }
  if (patch.language !== undefined) {
    const lang = patch.language.trim().slice(0, 32);
    store.metaSet(VOICE_LANGUAGE_KEY, lang || null);
  }
  if (patch.vocabulary !== undefined) {
    const vocab = cleanVocabulary(patch.vocabulary);
    store.metaSet(VOICE_VOCABULARY_KEY, vocab.length ? JSON.stringify(vocab) : null);
  }
  if (patch.autoSend !== undefined) {
    store.metaSet(VOICE_AUTO_SEND_KEY, patch.autoSend ? "1" : null);
  }
}

/**
 * Resolves which voice model handles a dictation session.
 * When `settings.voiceModel` is set, only that exact model matches (no silent fallback if removed).
 * When null (automatic), prefers streaming models first, then dedicated transcription endpoints, then audio chat models.
 */
export function resolveVoiceModel(
  settings: Pick<SavedVoiceSettings, "voiceModel">,
  available: readonly VoiceModel[],
): VoiceModel | null {
  if (settings.voiceModel !== null) {
    return available.find((model) => model.id === settings.voiceModel) ?? null;
  }
  return (
    available.find((model) => model.streaming) ??
    available.find((model) => model.api === "transcriptions") ??
    available[0] ??
    null
  );
}

export interface VoiceVocabularyStore {
  sessions: { getSession(id: string): { agentId: string; title?: string } | undefined };
  agents: { getAgent(id: string): { name: string } | undefined };
}

/** Builds up to 100 deduplicated biasing terms from the user's glossary and the active session context. */
export function collectSessionVocabulary(
  store: VoiceVocabularyStore,
  sessionId: string | undefined,
  userVocabulary: readonly string[],
): string[] {
  const extra: string[] = [];
  if (sessionId) {
    try {
      const session = store.sessions.getSession(sessionId);
      if (session) {
        const agent = store.agents.getAgent(session.agentId);
        if (agent?.name) extra.push(agent.name);
        if (session.title) extra.push(session.title);
      }
    } catch {
      // session lookup is best-effort for vocabulary biasing
    }
  }
  return cleanVocabulary([...userVocabulary, ...extra], 100);
}
