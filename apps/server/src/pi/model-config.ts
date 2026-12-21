import { DEFAULT_MODEL_DEADLINES, OPENAI_KNOWN_MODELS } from "@rei/protocol";

// The default model for new agents and the deadlines of every model call (models.json). Each agent has its own model.

/** Model-call deadlines: no first event in 15 minutes, 15 minutes without an event, 2 hours per call including retries. */
export interface Deadlines {
  firstEventMs: number;
  idleMs: number;
  totalMs: number;
}
export const DEFAULT_DEADLINES: Deadlines = DEFAULT_MODEL_DEADLINES;

/** A user's limits for one model choice. A missing field means "use the detected or built-in value". */
export interface ModelOverride {
  contextWindow?: number;
  maxTokens?: number;
}

export const MAX_MODEL_LIMIT = 10_000_000;

export interface ModelsConfig {
  /** The model a new agent starts with, and the default for chat titles. */
  default: string;
  /** The deadlines of every model call. */
  deadlines: Deadlines;
  /** Keyed by model choice (`connectionId/model`, or a bare OpenAI id). */
  overrides: Record<string, ModelOverride>;
}

/** A limit a user or provider can give: a whole number of tokens within the range we store. */
export function validLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_MODEL_LIMIT;
}

/** What `${REI_DATA}/models.json` holds when nobody has edited it. */
export const DEFAULT_MODELS_JSON = { default: "gpt-6.1-sol" } as const;

/**
 * Maintained OpenAI chat choices, newest first. Used only for a connected OpenAI provider without explicit model IDs;
 * the SDK catalog also contains legacy models and is not a selectable-provider catalog.
 */
export const KNOWN_MODELS: readonly string[] = OPENAI_KNOWN_MODELS;

/**
 * The model a call uses: the agent's own (every agent has one; see `AgentStore.backfillModels`), else the default for
 * new agents, for a row written before it was set.
 */
export const modelFor = (config: ModelsConfig, agentModel: string | null): string => agentModel ?? config.default;

/** Reads the file the host gives us (see `ModelsConfigSource`). */
export interface ModelsConfigSource {
  read(): Promise<unknown>;
  write?(value: ModelsConfig): Promise<void> | void;
}

function positive(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function deadlinesOf(value: unknown): Deadlines {
  const e = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return {
    firstEventMs: positive(e.firstEventMs, DEFAULT_DEADLINES.firstEventMs),
    idleMs: positive(e.idleMs, DEFAULT_DEADLINES.idleMs),
    totalMs: positive(e.totalMs, DEFAULT_DEADLINES.totalMs),
  };
}

const modelName = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

/**
 * Reads models.json: `{ "default": "gpt-6.1-sol", "deadlines": { "firstEventMs", "idleMs", "totalMs" }, "models": {…} }`.
 * A file from before per-agent models (`fast` and `standard` entries, each a model id or `{ model, …deadlines }`) reads
 * as its `standard` model and deadlines; `fast` is ignored. Anything missing or invalid falls back to the default.
 */
export function parseModelsConfig(raw: unknown): ModelsConfig {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const legacy = obj.standard;
  const legacyObject = legacy && typeof legacy === "object" ? (legacy as Record<string, unknown>) : undefined;
  return {
    default:
      modelName(obj.default) ?? modelName(legacy) ?? modelName(legacyObject?.model) ?? DEFAULT_MODELS_JSON.default,
    deadlines: deadlinesOf(obj.deadlines ?? legacyObject),
    overrides: parseModelOverrides(obj.models),
  };
}

/** The `models` object of models.json: `{ "<choice>": { "contextWindow", "maxTokens" } }`. Invalid entries are dropped. */
export function parseModelOverrides(raw: unknown): Record<string, ModelOverride> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, ModelOverride> = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!id.trim() || id.length > 200 || !value || typeof value !== "object" || Array.isArray(value)) continue;
    const e = value as Record<string, unknown>;
    const override: ModelOverride = {};
    if (validLimit(e.contextWindow)) override.contextWindow = e.contextWindow;
    if (validLimit(e.maxTokens)) override.maxTokens = e.maxTokens;
    if (Object.keys(override).length > 0) out[id] = override;
  }
  return out;
}
