// Settings, models, model providers and embedding (issue 15), and the agents' own settings. Request and response types
// still live in ../api.ts and ../gateway.ts as interfaces; each schema here is checked against its interface at compile
// time.

import {
  arr,
  bool,
  int,
  lit,
  map,
  nullable,
  obj,
  oneOf,
  opt,
  type Static,
  str,
  union,
} from "@earendil-works/pi-schema";
import type {
  AgentInstructionsResponse,
  BehaviorSettings,
  BehaviorSettingsResponse,
  ContextSettings,
  CreateAgentRequest,
  CreateAgentResponse,
  FirstTimeSetupSettings,
  ImageSettings,
  MemoryExtractionSettings,
  ModelSettingsResponse,
  ModelsResponse,
  TimeZoneSettings,
  TitleSettings,
  UpdateAgentRequest,
  UpdateAgentResponse,
  UpdateBehaviorSettingsRequest,
  UpdateContextSettingsRequest,
  UpdateFirstTimeSetupRequest,
  UpdateImageSettingsRequest,
  UpdateMemoryExtractionRequest,
  UpdateModelSettingsRequest,
  UpdateTimeZoneRequest,
  UpdateTitleSettingsRequest,
  UpdateVoiceSettingsRequest,
  VoiceSettings,
} from "../api.ts";
import type {
  BackupPasswordResponse,
  BackupRepositoryRequest,
  BackupRun,
  BackupSettings,
  UpdateBackupSettingsRequest,
} from "../backup.ts";
import {
  type CheckAudioInputRequest,
  type CheckAudioInputResponse,
  type CheckEmbeddingSetupResponse,
  type CheckImageModelRequest,
  type CheckImageModelResponse,
  type EmbeddingSetupSettings,
  IMAGE_ASPECT_RATIOS,
  IMAGE_BACKGROUNDS,
  IMAGE_FORMATS,
  IMAGE_RESOLUTIONS,
  type ImageModel,
  type ModelLimits,
  type ProviderConnection,
  type ProviderConnectionsResponse,
  type SaveEmbeddingSetupSettings,
  type SaveProviderConnectionRequest,
  type SaveSearchSetupSettings,
  type ScanProviderModelsRequest,
  type ScanProviderModelsResponse,
  type SearchSetupSettings,
  type SetAudioInputRequest,
  VOICE_MODEL_APIS,
  VOICE_MODES,
  type VoiceModel,
  type WebSearchSetupStatus,
} from "../gateway.ts";
import { SANDBOX_NETWORK_MODES, type SandboxNetworkSettings, type UpdateSandboxNetworkRequest } from "../network.ts";
import type { FetchSetupSettings, SaveFetchSetupSettings } from "../read.ts";
import { FETCH_PROVIDER_IDS } from "../read.ts";
import { THINKING_LEVELS } from "../thinking.ts";
import { OkSchema } from "./auth.ts";
import { defineRoute, named } from "./define.ts";
import { AgentCapabilitiesPatchSchema, AgentSchema, ProfileInputSchema, SessionSchema } from "./entities.ts";
import type { Same } from "./same.ts";

const ThinkingLevelSchema = oneOf(THINKING_LEVELS);

// ---- agents ---------------------------------------------------------------------------------------------------------

const AgentIdentitySchema = obj({
  name: str({ description: "The chosen agent name." }),
  avatar: str({ description: "The chosen agent avatar." }),
});
true satisfies Same<Static<typeof AgentIdentitySchema>, CreateAgentRequest>;
export const CreateAgentRequestSchema = union([
  AgentIdentitySchema,
  obj(
    { description: str({ description: "Legacy description used to derive a name locally." }) },
    { description: "Compatibility request for older clients." },
  ),
]);
export const CreateAgentResponseSchema = obj({ agent: AgentSchema, session: SessionSchema });
true satisfies Same<Static<typeof CreateAgentResponseSchema>, CreateAgentResponse>;
export const UpdateAgentRequestSchema = obj({
  avatar: opt(str()),
  name: opt(str()),
  description: opt(str()),
  model: opt(str()),
  homeModel: opt(nullable(str())),
  thinkingLevel: opt(ThinkingLevelSchema),
  networkMode: opt(oneOf(SANDBOX_NETWORK_MODES)),
  defaultProfile: opt(ProfileInputSchema),
  allowedConnectorIds: opt(nullable(arr(str({ minLength: 1, maxLength: 200 }), { maxItems: 1000 }))),
  allowedKnowledgePageIds: opt(nullable(arr(str({ minLength: 1, maxLength: 200 }), { maxItems: 100 }))),
  allowedSpaceIds: opt(nullable(arr(str({ minLength: 1, maxLength: 200 }), { maxItems: 200 }))),
  canCreateTriggersForOtherAgents: opt(bool()),
  capabilities: opt(AgentCapabilitiesPatchSchema),
  instructions: opt(str()),
});
true satisfies Same<Static<typeof UpdateAgentRequestSchema>, UpdateAgentRequest>;
export const UpdateAgentResponseSchema = obj({ agent: AgentSchema });
true satisfies Same<Static<typeof UpdateAgentResponseSchema>, UpdateAgentResponse>;
export const AgentInstructionsResponseSchema = obj({
  instructions: str(),
  maxLength: int(),
  history: arr(obj({ at: int(), author: oneOf(["user", "agent"]), text: str() })),
});
true satisfies Same<Static<typeof AgentInstructionsResponseSchema>, AgentInstructionsResponse>;

export const createAgentRoute = defineRoute({
  method: "POST",
  path: "/api/agents",
  tag: "agents",
  summary: "Create an agent with a chosen name and avatar.",
  description:
    'Answers the agent and its home chat, and sends agent.upserted and session.upserted. Errors: "bad_request", "bad_avatar".',
  body: CreateAgentRequestSchema,
  response: CreateAgentResponseSchema,
});
export const updateAgentRoute = defineRoute({
  method: "PATCH",
  path: "/api/agents/:id",
  tag: "agents",
  summary:
    "Change an agent's look, name, description, model, thinking effort, sandbox network, profile, connectors or instructions.",
  description:
    'Everything is checked before anything changes. Sends agent.upserted. Errors: "not_found", "bad_avatar", "bad_request".',
  body: UpdateAgentRequestSchema,
  response: UpdateAgentResponseSchema,
  fieldCodes: { avatar: "bad_avatar" },
});
export const deleteAgentRoute = defineRoute({
  method: "DELETE",
  path: "/api/agents/:id",
  tag: "agents",
  summary: "Delete an agent with its chats, triggers, grants and memory.",
  description: 'Sends agent.removed. Errors: "not_found", "default_agent" (409).',
  response: OkSchema,
});
export const agentInstructionsRoute = defineRoute({
  method: "GET",
  path: "/api/agents/:id/instructions",
  tag: "agents",
  summary: "An agent's instructions and their earlier versions, newest first.",
  description: 'Errors: "not_found".',
  response: AgentInstructionsResponseSchema,
});

// ---- models ---------------------------------------------------------------------------------------------------------

export const ModelsResponseSchema = named(
  "ModelCatalog",
  obj({
    default: str(),
    models: arr(str()),
    labels: opt(map(str())),
    thinkingLevels: opt(map(arr(ThinkingLevelSchema))),
  }),
);
true satisfies Same<Static<typeof ModelsResponseSchema>, ModelsResponse>;

const CapabilitySourceSchema = oneOf(["custom", "detected", "built_in", "unknown"]);
const LimitValueSchema = named("ModelLimitValue", obj({ value: nullable(int()), source: CapabilitySourceSchema }));
export const ModelDeadlinesSchema = named(
  "ModelDeadlines",
  obj({ firstEventMs: int(), idleMs: int(), totalMs: int() }),
);
export const ModelSettingsResponseSchema = named(
  "ModelSettings",
  obj({
    default: str(),
    deadlines: ModelDeadlinesSchema,
    capabilities: arr(
      named("ModelCapability", obj({ id: str(), contextWindow: LimitValueSchema, maxTokens: LimitValueSchema })),
    ),
  }),
);
true satisfies Same<Static<typeof ModelSettingsResponseSchema>, ModelSettingsResponse>;

/** Chat call deadlines, in milliseconds. */
const deadline = () => opt(int({ minimum: 1_000, maximum: 7_200_000 }));
const ModelDeadlinesPatchSchema = obj({
  firstEventMs: deadline(),
  idleMs: deadline(),
  totalMs: deadline(),
});
/** A token limit as the server stores it. */
const tokens = () => int({ minimum: 1, maximum: 10_000_000 });
export const UpdateModelSettingsRequestSchema = obj({
  default: opt(str()),
  deadlines: opt(ModelDeadlinesPatchSchema),
  capabilities: opt(
    map(obj({ contextWindow: opt(nullable(tokens())), maxTokens: opt(nullable(tokens())) }), {
      description: "Keyed by model choice; at most 500. null removes the user's value.",
    }),
  ),
});
true satisfies Same<Static<typeof UpdateModelSettingsRequestSchema>, UpdateModelSettingsRequest>;

export const modelsRoute = defineRoute({
  method: "GET",
  path: "/api/models",
  tag: "models",
  summary: "The models an agent can be set to, the default first.",
  response: ModelsResponseSchema,
});
export const modelSettingsRoute = defineRoute({
  method: "GET",
  path: "/api/settings/models",
  tag: "models",
  summary: "The default model for new agents, the model-call deadlines, and each offered model's limits.",
  description: 'Errors: "not_found" (no model catalog).',
  response: ModelSettingsResponseSchema,
});
export const updateModelSettingsRoute = defineRoute({
  method: "PUT",
  path: "/api/settings/models",
  tag: "models",
  summary: "Change the default model for new agents, the model-call deadlines, or per-model limit overrides.",
  description: 'Errors: "not_found", "bad_request".',
  body: UpdateModelSettingsRequestSchema,
  response: ModelSettingsResponseSchema,
});

// ---- settings -------------------------------------------------------------------------------------------------------

export const TitleSettingsSchema = named(
  "TitleSettings",
  obj({ enabled: bool(), model: nullable(str()), default: str() }),
);
true satisfies Same<Static<typeof TitleSettingsSchema>, TitleSettings>;
export const UpdateTitleSettingsRequestSchema = obj({ enabled: opt(bool()), model: opt(nullable(str())) });
true satisfies Same<Static<typeof UpdateTitleSettingsRequestSchema>, UpdateTitleSettingsRequest>;
export const MemoryExtractionSettingsSchema = named(
  "MemoryExtractionSettings",
  obj({ enabled: bool(), everyNTurns: int({ minimum: 2, maximum: 100 }) }),
);
true satisfies Same<Static<typeof MemoryExtractionSettingsSchema>, MemoryExtractionSettings>;
export const UpdateMemoryExtractionSchema = obj({
  enabled: opt(bool()),
  everyNTurns: opt(int({ minimum: 2, maximum: 100 })),
});
true satisfies Same<Static<typeof UpdateMemoryExtractionSchema>, UpdateMemoryExtractionRequest>;
export const FirstTimeSetupSettingsSchema = obj({ dismissed: bool() });
true satisfies Same<Static<typeof FirstTimeSetupSettingsSchema>, FirstTimeSetupSettings>;
export const UpdateFirstTimeSetupSchema = obj({ dismissed: bool() });
true satisfies Same<Static<typeof UpdateFirstTimeSetupSchema>, UpdateFirstTimeSetupRequest>;

const CompactionSchema = named(
  "CompactionSettings",
  obj({
    enabled: bool(),
    reserveTokens: int(),
    keepRecentTokens: int(),
    backgroundTokens: int(),
  }),
);
const CompactionPatchSchema = named(
  "CompactionOverride",
  obj({
    enabled: opt(bool()),
    reserveTokens: opt(int()),
    keepRecentTokens: opt(int()),
    backgroundTokens: opt(int()),
  }),
);
const HomeContextSchema = named(
  "HomeContextSettings",
  obj({ idleGapMinutes: int(), recentMessages: int(), maxTokens: int() }),
);
const HomeContextPatchSchema = obj({
  idleGapMinutes: opt(int()),
  recentMessages: opt(int()),
  maxTokens: opt(int()),
});
export const ContextSettingsSchema = named(
  "ContextSettings",
  obj({
    compaction: CompactionSchema,
    modelOverrides: map(CompactionPatchSchema),
    home: HomeContextSchema,
    defaults: named("ContextDefaults", obj({ compaction: CompactionSchema, home: HomeContextSchema })),
  }),
);
true satisfies Same<Static<typeof ContextSettingsSchema>, ContextSettings>;
export const UpdateContextSettingsRequestSchema = obj({
  compaction: opt(nullable(CompactionPatchSchema)),
  modelOverrides: opt(map(CompactionPatchSchema)),
  home: opt(nullable(HomeContextPatchSchema)),
});
true satisfies Same<Static<typeof UpdateContextSettingsRequestSchema>, UpdateContextSettingsRequest>;

const BehaviorSettingsSchema = named(
  "BehaviorSettings",
  obj({
    runLimits: named("BehaviorRunLimits", obj({ maxModelCalls: int(), maxRunMinutes: int() })),
    retry: named("BehaviorRetry", obj({ maxRetries: int(), baseDelaySeconds: int() })),
    memory: named("BehaviorMemory", obj({ injectProfile: bool(), injectRecent: bool(), historyHits: int() })),
    generation: named("BehaviorGeneration", obj({ maxOutputTokens: nullable(int()) })),
    discovery: named("BehaviorDiscovery", obj({ maxConnectorTools: int(), maxSkills: int() })),
    search: named("BehaviorSearch", obj({ useOpenAiNativeSearch: bool() })),
    chat: named("BehaviorChat", obj({ whenBusy: oneOf(["steer", "queue"]) })),
    devices: named("BehaviorDevices", obj({ downloadLimitMiB: int() })),
  }),
);
true satisfies Same<Static<typeof BehaviorSettingsSchema>, BehaviorSettings>;
export const BehaviorSettingsResponseSchema = named(
  "BehaviorSettingsResponse",
  obj({
    settings: BehaviorSettingsSchema,
    defaults: BehaviorSettingsSchema,
    ceilings: named("BehaviorCeilings", obj({ maxModelCalls: int(), maxRunMinutes: int(), maxRetries: int() })),
  }),
);
true satisfies Same<Static<typeof BehaviorSettingsResponseSchema>, BehaviorSettingsResponse>;
export const UpdateBehaviorSettingsRequestSchema = nullable(
  obj({
    runLimits: opt(obj({ maxModelCalls: opt(int()), maxRunMinutes: opt(int()) })),
    retry: opt(obj({ maxRetries: opt(int()), baseDelaySeconds: opt(int()) })),
    memory: opt(obj({ injectProfile: opt(bool()), injectRecent: opt(bool()), historyHits: opt(int()) })),
    generation: opt(obj({ maxOutputTokens: opt(nullable(int())) })),
    discovery: opt(obj({ maxConnectorTools: opt(int()), maxSkills: opt(int()) })),
    search: opt(obj({ useOpenAiNativeSearch: opt(bool()) })),
    codeMode: opt(
      obj(
        { enabled: opt(bool()) },
        {
          deprecated: true,
          description: "Ignored: code mode is always on. Accepted because the 0.3.x apps still send it.",
        },
      ),
    ),
    chat: opt(obj({ whenBusy: opt(oneOf(["steer", "queue"])) })),
    devices: opt(obj({ downloadLimitMiB: opt(int()) })),
  }),
);
true satisfies Same<Static<typeof UpdateBehaviorSettingsRequestSchema>, UpdateBehaviorSettingsRequest>;

export const TimeZoneSettingsSchema = named("TimeZoneSettings", obj({ timeZone: nullable(str()) }));
true satisfies Same<Static<typeof TimeZoneSettingsSchema>, TimeZoneSettings>;
export const UpdateTimeZoneRequestSchema = obj({
  timeZone: str({ description: "An IANA time zone, such as Asia/Macau." }),
});
true satisfies Same<Static<typeof UpdateTimeZoneRequestSchema>, UpdateTimeZoneRequest>;

const BackupRetentionSchema = named(
  "BackupRetention",
  obj({
    daily: int({ minimum: 0, maximum: 999 }),
    weekly: int({ minimum: 0, maximum: 999 }),
    monthly: int({ minimum: 0, maximum: 999 }),
  }),
);
export const BackupRunSchema = named(
  "BackupRun",
  obj({
    id: str(),
    trigger: oneOf(["schedule", "manual"]),
    status: oneOf(["running", "ok", "failed"]),
    startedAt: int(),
    finishedAt: nullable(int()),
    snapshotId: nullable(str()),
    bytesAdded: nullable(int()),
    counts: nullable(map(int())),
    error: nullable(str()),
    maintenance: nullable(str()),
  }),
);
true satisfies Same<Static<typeof BackupRunSchema>, BackupRun>;
export const BackupSettingsSchema = named(
  "BackupSettings",
  obj({
    available: bool(),
    enabled: bool(),
    time: str(),
    timeZone: str(),
    retention: BackupRetentionSchema,
    repository: oneOf(["none", "pending", "ready"]),
    path: str(),
    running: bool(),
    lastRun: nullable(BackupRunSchema),
    lastSuccessAt: nullable(int()),
    nextRunAt: nullable(int()),
    stale: bool(),
    snapshots: nullable(int()),
    repositoryBytes: nullable(int()),
    history: arr(BackupRunSchema),
  }),
);
true satisfies Same<Static<typeof BackupSettingsSchema>, BackupSettings>;
export const UpdateBackupSettingsRequestSchema = obj({
  enabled: opt(bool()),
  time: opt(str({ description: "A 24-hour time, HH:mm, in the user's time zone." })),
  retention: opt(BackupRetentionSchema),
});
true satisfies Same<Static<typeof UpdateBackupSettingsRequestSchema>, UpdateBackupSettingsRequest>;
export const BackupPasswordResponseSchema = obj({ password: str() });
true satisfies Same<Static<typeof BackupPasswordResponseSchema>, BackupPasswordResponse>;
export const BackupRepositoryRequestSchema = union([
  obj({ mode: lit("create"), confirmed: lit(true) }),
  obj({ mode: lit("connect"), password: str({ minLength: 1, maxLength: 1000 }) }),
]);
true satisfies Same<Static<typeof BackupRepositoryRequestSchema>, BackupRepositoryRequest>;

/** The fewest and the most days Settings > Storage can keep traces. */
export const TRACE_DAYS_MIN = 7;
export const TRACE_DAYS_MAX = 3650;
export const StorageUsageSchema = named(
  "StorageUsage",
  obj({
    traces: int({ description: "What model and tool calls sent and received, shown in Inspect." }),
    chats: int({ description: "The conversations themselves." }),
    database: int({
      description:
        "Everything else Rei remembers: settings, memory, Knowledge, Spaces and the search index inside SQLite.",
    }),
    files: int({ description: "Uploads and Library files, in the object store or on this disk." }),
    backupCopy: int({ description: "The copy each backup prepares before it is encrypted into the repository." }),
    other: int({ description: "The rest of the data directory." }),
  }),
);
export type StorageUsage = Static<typeof StorageUsageSchema>;
export const StorageSettingsSchema = named(
  "StorageSettings",
  obj({
    traceDays: nullable(int({ description: "Days a trace is kept. Null: until its chat is deleted." })),
    usage: nullable(StorageUsageSchema),
    measuredAt: nullable(int()),
    disk: nullable(
      obj({
        freeBytes: int(),
        totalBytes: int(),
        low: bool({ description: "Under 5 GB is free, or a tenth of a smaller disk." }),
      }),
    ),
  }),
);
export type StorageSettings = Static<typeof StorageSettingsSchema>;
export const UpdateStorageSettingsRequestSchema = obj({
  traceDays: nullable(int({ minimum: TRACE_DAYS_MIN, maximum: TRACE_DAYS_MAX })),
});
export type UpdateStorageSettingsRequest = Static<typeof UpdateStorageSettingsRequestSchema>;

export const SandboxNetworkSettingsSchema = named(
  "SandboxNetworkSettings",
  obj({ whitelist: arr(str()), defaults: arr(str()) }),
);
true satisfies Same<Static<typeof SandboxNetworkSettingsSchema>, SandboxNetworkSettings>;
export const UpdateSandboxNetworkRequestSchema = union([
  obj({ whitelist: arr(str(), { maxItems: 200 }) }),
  obj({ reset: lit(true) }),
]);
true satisfies Same<Static<typeof UpdateSandboxNetworkRequestSchema>, UpdateSandboxNetworkRequest>;

export const titleSettingsRoute = defineRoute({
  method: "GET",
  path: "/api/settings/titles",
  tag: "settings",
  summary: "Whether a model writes chat titles, and with which model.",
  description: 'Errors: "not_found".',
  response: TitleSettingsSchema,
});
export const updateTitleSettingsRoute = defineRoute({
  method: "PUT",
  path: "/api/settings/titles",
  tag: "settings",
  summary: "Turn model-written chat titles on or off, or pick their model.",
  description: 'Errors: "not_found", "bad_request" (a model id that is empty, over 100 characters or has spaces).',
  body: UpdateTitleSettingsRequestSchema,
  response: TitleSettingsSchema,
});
export const memoryExtractionRoute = defineRoute({
  method: "GET",
  path: "/api/settings/memory-extraction",
  tag: "settings",
  summary: "Whether finished chats are reviewed in the background to save durable facts.",
  description: 'Errors: "not_found".',
  response: MemoryExtractionSettingsSchema,
});
export const updateMemoryExtractionRoute = defineRoute({
  method: "PUT",
  path: "/api/settings/memory-extraction",
  tag: "settings",
  summary: "Turn background memory extraction on or off.",
  description: 'Errors: "not_found".',
  body: UpdateMemoryExtractionSchema,
  response: MemoryExtractionSettingsSchema,
});
export const firstTimeSetupRoute = defineRoute({
  method: "GET",
  path: "/api/settings/first-time-setup",
  tag: "settings",
  summary: "Whether the first-time setup dialog is switched off for this instance.",
  description: "Errors: none.",
  response: FirstTimeSetupSettingsSchema,
});
export const updateFirstTimeSetupRoute = defineRoute({
  method: "PUT",
  path: "/api/settings/first-time-setup",
  tag: "settings",
  summary: "Switch the first-time setup dialog off for good, or back on.",
  description: "Errors: none.",
  body: UpdateFirstTimeSetupSchema,
  response: FirstTimeSetupSettingsSchema,
});
export const behaviorSettingsRoute = defineRoute({
  method: "GET",
  path: "/api/settings/behavior",
  tag: "settings",
  summary: "Agent behavior limits and options, their defaults and the server's ceilings.",
  description: 'Errors: "not_found".',
  response: BehaviorSettingsResponseSchema,
});
export const updateBehaviorSettingsRoute = defineRoute({
  method: "PUT",
  path: "/api/settings/behavior",
  tag: "settings",
  summary: "Change any part of the behavior settings; null resets them all.",
  description: 'Changes apply from the next model call. Errors: "not_found", "bad_request" (a value out of range).',
  body: UpdateBehaviorSettingsRequestSchema,
  response: BehaviorSettingsResponseSchema,
});
export const contextSettingsRoute = defineRoute({
  method: "GET",
  path: "/api/settings/context",
  tag: "settings",
  summary: "Automatic compaction, per-model overrides and home chat trimming, with their defaults.",
  response: ContextSettingsSchema,
});
export const updateContextSettingsRoute = defineRoute({
  method: "PUT",
  path: "/api/settings/context",
  tag: "settings",
  summary: "Change any part of the context settings; null for a part resets it.",
  description: 'Errors: "bad_request" (a value out of range).',
  body: UpdateContextSettingsRequestSchema,
  response: ContextSettingsSchema,
});
export const timeZoneRoute = defineRoute({
  method: "GET",
  path: "/api/settings/time-zone",
  tag: "settings",
  summary: "The user's saved IANA time zone, or null before one is saved.",
  response: TimeZoneSettingsSchema,
});
export const updateTimeZoneRoute = defineRoute({
  method: "PUT",
  path: "/api/settings/time-zone",
  tag: "settings",
  summary: "Save the user's time zone.",
  description: 'Errors: "bad_request" (not an IANA time zone).',
  body: UpdateTimeZoneRequestSchema,
  response: TimeZoneSettingsSchema,
});
export const backupSettingsRoute = defineRoute({
  method: "GET",
  path: "/api/settings/backups",
  tag: "settings",
  summary: "Backups: the schedule, the repository, the last runs and whether they are stale.",
  response: BackupSettingsSchema,
});
export const updateBackupSettingsRoute = defineRoute({
  method: "PUT",
  path: "/api/settings/backups",
  tag: "settings",
  summary: "Turn backups on or off, set the daily time and the retention.",
  description: 'Errors: "bad_request", "backups_unavailable", "repository_missing".',
  body: UpdateBackupSettingsRequestSchema,
  response: BackupSettingsSchema,
});
export const backupPasswordRoute = defineRoute({
  method: "POST",
  path: "/api/settings/backups/password",
  tag: "settings",
  summary: "Generate the password of a repository to be created. It is shown once and never again.",
  description: 'Errors: "backups_unavailable", "repository_exists".',
  response: BackupPasswordResponseSchema,
});
export const backupRepositoryRoute = defineRoute({
  method: "POST",
  path: "/api/settings/backups/repository",
  tag: "settings",
  summary: "Create the repository with the generated password, or connect one that already exists.",
  description: 'Errors: "backups_unavailable", "bad_request", "repository_exists", "repository_failed".',
  body: BackupRepositoryRequestSchema,
  response: BackupSettingsSchema,
});
export const forgetBackupRepositoryRoute = defineRoute({
  method: "DELETE",
  path: "/api/settings/backups/repository",
  tag: "settings",
  summary:
    "Forget the repository and its password and turn backups off. The repository's files are left where they are.",
  response: BackupSettingsSchema,
});
export const runBackupRoute = defineRoute({
  method: "POST",
  path: "/api/settings/backups/run",
  tag: "settings",
  summary: "Start a backup now.",
  description: 'Errors: "backups_unavailable", "repository_missing", "backup_running".',
  response: BackupSettingsSchema,
});
export const storageSettingsRoute = defineRoute({
  method: "GET",
  path: "/api/settings/storage",
  tag: "settings",
  summary: "What Rei's data takes on disk, how much room is left, and how long traces are kept.",
  response: StorageSettingsSchema,
});
export const updateStorageSettingsRoute = defineRoute({
  method: "PUT",
  path: "/api/settings/storage",
  tag: "settings",
  summary: "Set how many days traces are kept; null keeps them until their chat is deleted.",
  description:
    'Older requests, answers, tool data and pictures are deleted within minutes and then daily, and cannot be brought back. Chats, steps, times and token counts stay. Errors: "bad_request".',
  body: UpdateStorageSettingsRequestSchema,
  response: StorageSettingsSchema,
});
export const sandboxNetworkRoute = defineRoute({
  method: "GET",
  path: "/api/settings/sandbox-network",
  tag: "settings",
  summary: "The hosts restricted agents reach without asking, and the defaults a reset restores.",
  response: SandboxNetworkSettingsSchema,
});
export const updateSandboxNetworkRoute = defineRoute({
  method: "PUT",
  path: "/api/settings/sandbox-network",
  tag: "settings",
  summary: "Replace the whitelist, or restore the defaults with { reset: true }.",
  description: 'Errors: "bad_request" (an entry that is not valid, or more than 200).',
  body: UpdateSandboxNetworkRequestSchema,
  response: SandboxNetworkSettingsSchema,
});

// ---- model providers ------------------------------------------------------------------------------------------------

const ProviderKindSchema = oneOf(["openai", "openai-compatible", "gemini", "decision", "transcription"]);
const CustomEndpointApiSchema = oneOf(["chat", "responses"]);
const DecisionEndpointApiSchema = oneOf(["systemone", "cloudflare"]);
export const ModelLimitsSchema = named("ModelLimits", obj({ contextWindow: opt(int()), maxTokens: opt(int()) }));
true satisfies Same<Static<typeof ModelLimitsSchema>, ModelLimits>;
export const ProviderConnectionSchema = named(
  "ProviderConnection",
  obj({
    id: str(),
    name: str(),
    kind: ProviderKindSchema,
    auth: oneOf(["oauth", "api_key"]),
    connected: bool(),
    baseUrl: opt(str()),
    api: opt(CustomEndpointApiSchema),
    decisionApi: opt(DecisionEndpointApiSchema),
    audioInput: opt(arr(str())),
    models: arr(str()),
    imageModels: opt(arr(str())),
    modelInfo: opt(map(ModelLimitsSchema)),
    replacedModels: opt(arr(named("ReplacedModel", obj({ from: str(), to: str() })))),
  }),
);
true satisfies Same<Static<typeof ProviderConnectionSchema>, ProviderConnection>;
export const ProviderConnectionsResponseSchema = obj({ connections: arr(ProviderConnectionSchema) });
true satisfies Same<Static<typeof ProviderConnectionsResponseSchema>, ProviderConnectionsResponse>;
export const ScanProviderModelsRequestSchema = obj({
  id: opt(str()),
  baseUrl: str(),
  apiKey: opt(str()),
  kind: opt(ProviderKindSchema),
});
true satisfies Same<Static<typeof ScanProviderModelsRequestSchema>, ScanProviderModelsRequest>;
export const ScanProviderModelsResponseSchema = obj({
  models: arr(str()),
  imageModels: opt(arr(str())),
  otherModels: opt(arr(str())),
  modelInfo: opt(map(ModelLimitsSchema)),
});
true satisfies Same<Static<typeof ScanProviderModelsResponseSchema>, ScanProviderModelsResponse>;
export const SaveProviderConnectionRequestSchema = obj({
  id: opt(str()),
  name: str(),
  kind: ProviderKindSchema,
  auth: opt(oneOf(["oauth", "api_key"])),
  apiKey: opt(str()),
  baseUrl: opt(str()),
  api: opt(CustomEndpointApiSchema),
  decisionApi: opt(DecisionEndpointApiSchema),
  audioInput: opt(arr(str(), { description: "Model IDs that accept audio input; chat providers only." })),
  models: opt(arr(str())),
  imageModels: opt(arr(str(), { description: "Gemini connections only: the image models." })),
  modelInfo: opt(map(ModelLimitsSchema, { description: "Keyed by model id; at most 200." })),
});
true satisfies Same<Static<typeof SaveProviderConnectionRequestSchema>, SaveProviderConnectionRequest>;
export const SetAudioInputRequestSchema = obj({ model: str(), enabled: bool() });
true satisfies Same<Static<typeof SetAudioInputRequestSchema>, SetAudioInputRequest>;
export const CheckAudioInputRequestSchema = obj({ model: str() });
true satisfies Same<Static<typeof CheckAudioInputRequestSchema>, CheckAudioInputRequest>;
export const CheckAudioInputResponseSchema = obj({
  ok: bool(),
  message: str(),
  connection: ProviderConnectionSchema,
});
true satisfies Same<Static<typeof CheckAudioInputResponseSchema>, CheckAudioInputResponse>;

export const ImageModelSchema = obj({
  id: str(),
  provider: str(),
  providerName: str(),
  model: str(),
  edits: bool(),
});
true satisfies Same<Static<typeof ImageModelSchema>, ImageModel>;
const ImageDefaultsSchema = obj({
  aspectRatio: opt(oneOf(IMAGE_ASPECT_RATIOS)),
  resolution: opt(oneOf(IMAGE_RESOLUTIONS)),
  format: opt(oneOf(IMAGE_FORMATS)),
  background: opt(oneOf(IMAGE_BACKGROUNDS)),
});
export const ImageSettingsSchema = obj({
  imageModel: nullable(str()),
  editModel: nullable(str()),
  defaults: ImageDefaultsSchema,
  models: arr(ImageModelSchema),
});
true satisfies Same<Static<typeof ImageSettingsSchema>, ImageSettings>;
export const UpdateImageSettingsRequestSchema = obj({
  imageModel: opt(nullable(str({ maxLength: 200 }))),
  editModel: opt(nullable(str({ maxLength: 200 }))),
  defaults: opt(ImageDefaultsSchema),
});
true satisfies Same<Static<typeof UpdateImageSettingsRequestSchema>, UpdateImageSettingsRequest>;
export const CheckImageModelRequestSchema = obj({ model: str() });
true satisfies Same<Static<typeof CheckImageModelRequestSchema>, CheckImageModelRequest>;
export const CheckImageModelResponseSchema = obj({
  ok: bool(),
  message: str(),
  image: opt(str()),
  mimeType: opt(str()),
});
true satisfies Same<Static<typeof CheckImageModelResponseSchema>, CheckImageModelResponse>;

const VoiceModelSchema = obj({
  id: str(),
  provider: str(),
  providerName: str(),
  model: str(),
  api: oneOf(VOICE_MODEL_APIS),
  streaming: bool(),
  supportsSmart: bool(),
});
true satisfies Same<Static<typeof VoiceModelSchema>, VoiceModel>;
export const VoiceSettingsSchema = obj({
  voiceModel: nullable(str()),
  mode: oneOf(VOICE_MODES),
  language: str(),
  vocabulary: arr(str()),
  autoSend: bool(),
  models: arr(VoiceModelSchema),
});
true satisfies Same<Static<typeof VoiceSettingsSchema>, VoiceSettings>;
export const UpdateVoiceSettingsRequestSchema = obj({
  voiceModel: opt(nullable(str({ maxLength: 200 }))),
  mode: opt(oneOf(VOICE_MODES)),
  language: opt(str({ maxLength: 32 })),
  vocabulary: opt(arr(str({ maxLength: 64 }), { maxItems: 200 })),
  autoSend: opt(bool()),
});
true satisfies Same<Static<typeof UpdateVoiceSettingsRequestSchema>, UpdateVoiceSettingsRequest>;

const FetchProviderSchema = oneOf(FETCH_PROVIDER_IDS);
const FetchSelectionFields = {
  providers: arr(FetchProviderSchema),
  providerOrder: arr(FetchProviderSchema),
};
const FetchSetupSettingsSchema = obj({
  ...FetchSelectionFields,
  providerStatus: arr(obj({ id: FetchProviderSchema, configured: bool() })),
});
true satisfies Same<Static<typeof FetchSetupSettingsSchema>, FetchSetupSettings>;
const SaveFetchSetupSettingsSchema = obj({ ...FetchSelectionFields, apiKey: opt(str()) });
true satisfies Same<Static<typeof SaveFetchSetupSettingsSchema>, SaveFetchSetupSettings>;

const SearchProviderSchema = oneOf(["brave", "tavily", "searxng", "exa", "exa-api", "codex-subscription", "tinyfish"]);
export const WebSearchSetupStatusSchema = obj({
  providers: arr(obj({ id: SearchProviderSchema, configured: bool() })),
});
true satisfies Same<Static<typeof WebSearchSetupStatusSchema>, WebSearchSetupStatus>;
export const SearchSetupSettingsSchema = obj({
  providers: arr(SearchProviderSchema),
  searxngUrl: str(),
  exaAuth: opt(oneOf(["keyless", "api_key"])),
  codexModel: opt(str()),
  providerOrder: opt(arr(SearchProviderSchema)),
  providerStatus: opt(
    arr(obj({ id: SearchProviderSchema, configured: bool(), limitedUntil: nullable(int()), lastError: opt(str()) })),
  ),
});
true satisfies Same<Static<typeof SearchSetupSettingsSchema>, SearchSetupSettings>;
export const SaveSearchSetupSettingsSchema = obj({
  providers: arr(SearchProviderSchema),
  searxngUrl: str(),
  exaAuth: opt(oneOf(["keyless", "api_key"])),
  codexModel: opt(str()),
  providerOrder: opt(arr(SearchProviderSchema)),
  providerStatus: opt(
    arr(obj({ id: SearchProviderSchema, configured: bool(), limitedUntil: nullable(int()), lastError: opt(str()) })),
  ),
  apiKeys: opt(
    obj({ brave: opt(str()), tavily: opt(str()), searxng: opt(str()), exa: opt(str()), tinyfish: opt(str()) }),
  ),
});
true satisfies Same<Static<typeof SaveSearchSetupSettingsSchema>, SaveSearchSetupSettings>;

export const OpenAiOAuthStartResponseSchema = obj({ authorizationUrl: str() });
export const OpenAiOAuthStatusSchema = named(
  "OpenAiOAuthStatus",
  obj({
    pending: bool(),
    authorizationUrl: opt(str()),
    error: opt(str()),
  }),
);
export type OpenAiOAuthStatus = Static<typeof OpenAiOAuthStatusSchema>;
export const OpenAiOAuthCallbackRequestSchema = obj({
  url: str({ description: "The address the sign-in page ended on, pasted by the user." }),
});

export const CodexImagesStatusSchema = obj({
  enabled: bool({ description: "False when Rei has no gateway connection for Codex Images." }),
  signedIn: bool(),
  pending: bool({ description: "A device-code sign-in is waiting for approval." }),
  userCode: opt(str()),
  verificationUrl: opt(str()),
  error: opt(str({ description: "Why the last sign-in did not finish." })),
});
export type CodexImagesStatus = Static<typeof CodexImagesStatusSchema>;
export const CodexImagesSignInResponseSchema = obj({ userCode: str(), verificationUrl: str() });

const gateway = 'Errors: "gateway_unavailable" (503) when the server has no gateway.';
export const providersRoute = defineRoute({
  method: "GET",
  path: "/api/providers",
  tag: "providers",
  summary: "The model provider connections, without their credentials.",
  response: ProviderConnectionsResponseSchema,
});
export const saveProviderRoute = defineRoute({
  method: "POST",
  path: "/api/providers",
  tag: "providers",
  summary: "Add or change a provider connection (OpenAI or a custom OpenAI-compatible endpoint).",
  description: `Credentials are write-only. ${gateway}`,
  body: SaveProviderConnectionRequestSchema,
  response: ProviderConnectionSchema,
  status: 201,
});
export const removeProviderRoute = defineRoute({
  method: "DELETE",
  path: "/api/providers/:id",
  tag: "providers",
  summary: "Remove a provider connection.",
  description: `Errors: "provider_in_use" (409). ${gateway}`,
  status: 204,
});
export const scanProviderModelsRoute = defineRoute({
  method: "POST",
  path: "/api/providers/scan",
  tag: "providers",
  summary: "List the models a custom endpoint offers, and the limits it reports, without saving anything.",
  description: gateway,
  body: ScanProviderModelsRequestSchema,
  response: ScanProviderModelsResponseSchema,
});
export const scanProviderLimitsRoute = defineRoute({
  method: "POST",
  path: "/api/providers/:id/limits/scan",
  tag: "providers",
  summary: "Re-read a custom endpoint's model limits and save them, models unchanged.",
  description: `Errors: "bad_request" (not a custom endpoint). ${gateway}`,
  response: ProviderConnectionSchema,
});
export const setAudioInputRoute = defineRoute({
  method: "PUT",
  path: "/api/providers/:id/audio-input",
  tag: "providers",
  summary: "Turn a model's audio-input flag on or off.",
  description: `Only models of a chat provider can take audio. Errors: "bad_request". ${gateway}`,
  body: SetAudioInputRequestSchema,
  response: ProviderConnectionSchema,
});
export const checkAudioInputRoute = defineRoute({
  method: "POST",
  path: "/api/providers/:id/audio-input/check",
  tag: "providers",
  summary: "Send a one-second generated clip to a model; a reply turns its audio-input flag on.",
  description: `A smoke check: an endpoint that ignores audio still passes. An endpoint error answers 200 with ok false. Errors: "bad_request". ${gateway}`,
  body: CheckAudioInputRequestSchema,
  response: CheckAudioInputResponseSchema,
});
export const checkImageModelRoute = defineRoute({
  method: "POST",
  path: "/api/providers/:id/image-check",
  tag: "providers",
  summary: "Make one real 1K image with a Gemini image model (billed) and return it.",
  description: `A smoke check. A provider error answers 200 with ok false and the redacted message. Errors: "bad_request". ${gateway}`,
  body: CheckImageModelRequestSchema,
  response: CheckImageModelResponseSchema,
});
export const imageSettingsRoute = defineRoute({
  method: "GET",
  path: "/api/settings/images",
  tag: "settings",
  summary: "The image and edit models, the default image options, and the image models the gateway offers now.",
  response: ImageSettingsSchema,
});
export const updateImageSettingsRoute = defineRoute({
  method: "PUT",
  path: "/api/settings/images",
  tag: "settings",
  summary: "Change the image model, the edit model or the default image options.",
  description: 'Errors: "bad_request" (a model id that is not `<provider>/<model>`).',
  body: UpdateImageSettingsRequestSchema,
  response: ImageSettingsSchema,
});
export const voiceSettingsRoute = defineRoute({
  method: "GET",
  path: "/api/settings/voice",
  tag: "settings",
  summary: "Voice input defaults and the streaming or batch transcription models the gateway offers now.",
  response: VoiceSettingsSchema,
});
export const updateVoiceSettingsRoute = defineRoute({
  method: "PUT",
  path: "/api/settings/voice",
  tag: "settings",
  summary: "Change the voice input model, mode, language, glossary or auto-send preference.",
  description: 'Errors: "bad_request" (a model id that is not `<provider>/<model>`).',
  body: UpdateVoiceSettingsRequestSchema,
  response: VoiceSettingsSchema,
});
export const searchStatusRoute = defineRoute({
  method: "GET",
  path: "/api/providers/search-status",
  tag: "providers",
  summary: "Which web search providers are configured.",
  response: WebSearchSetupStatusSchema,
});
export const searchSettingsRoute = defineRoute({
  method: "GET",
  path: "/api/providers/search-settings",
  tag: "providers",
  summary: "The web search providers in the order they are tried, without their keys.",
  description: gateway,
  response: SearchSetupSettingsSchema,
});
export const saveSearchSettingsRoute = defineRoute({
  method: "POST",
  path: "/api/providers/search-settings",
  tag: "providers",
  summary: "Save the web search setup; a blank key keeps the stored one.",
  description: gateway,
  body: SaveSearchSetupSettingsSchema,
  response: SearchSetupSettingsSchema,
});
export const fetchSettingsRoute = defineRoute({
  method: "GET",
  path: "/api/providers/fetch-settings",
  tag: "providers",
  summary: "The web fetch providers in the order they are tried, without credentials.",
  description: gateway,
  response: FetchSetupSettingsSchema,
});
export const saveFetchSettingsRoute = defineRoute({
  method: "POST",
  path: "/api/providers/fetch-settings",
  tag: "providers",
  summary: "Save the web fetch fallback order and enabled providers. A blank key keeps the current credential.",
  description: gateway,
  body: SaveFetchSetupSettingsSchema,
  response: FetchSetupSettingsSchema,
});
export const openAiOAuthStartRoute = defineRoute({
  method: "POST",
  path: "/api/providers/openai/oauth/start",
  tag: "providers",
  summary: "Start a ChatGPT sign-in; answers the page to open.",
  description: gateway,
  response: OpenAiOAuthStartResponseSchema,
});
export const openAiOAuthStatusRoute = defineRoute({
  method: "GET",
  path: "/api/providers/openai/oauth/status",
  tag: "providers",
  summary: "Whether a ChatGPT sign-in is waiting, and why the last one failed.",
  description: gateway,
  response: OpenAiOAuthStatusSchema,
});
export const openAiOAuthCallbackRoute = defineRoute({
  method: "POST",
  path: "/api/providers/openai/oauth/callback",
  tag: "providers",
  summary: "Finish a ChatGPT sign-in with the address its page ended on.",
  description: gateway,
  body: OpenAiOAuthCallbackRequestSchema,
  response: OkSchema,
});
export const openAiOAuthCancelRoute = defineRoute({
  method: "DELETE",
  path: "/api/providers/openai/oauth",
  tag: "providers",
  summary: "Cancel a ChatGPT sign-in that is waiting.",
  status: 204,
});

export const codexImagesStatusRoute = defineRoute({
  method: "GET",
  path: "/api/providers/codex-images",
  tag: "providers",
  summary: "Whether Codex Images is enabled and signed in, and any sign-in waiting for approval.",
  description: gateway,
  response: CodexImagesStatusSchema,
});
export const codexImagesSignInRoute = defineRoute({
  method: "POST",
  path: "/api/providers/codex-images/signin",
  tag: "providers",
  summary: "Start a Codex Images device-code sign-in; answers the code and the page to enter it on.",
  description: gateway,
  response: CodexImagesSignInResponseSchema,
});
export const codexImagesCancelRoute = defineRoute({
  method: "DELETE",
  path: "/api/providers/codex-images/signin",
  tag: "providers",
  summary: "Cancel a Codex Images sign-in that is waiting.",
  status: 204,
});
export const codexImagesSignOutRoute = defineRoute({
  method: "DELETE",
  path: "/api/providers/codex-images/credential",
  tag: "providers",
  summary: "Remove the saved Codex Images sign-in.",
  status: 204,
});

// ---- embedding ------------------------------------------------------------------------------------------------------

const EmbeddingProfileSchema = named(
  "EmbeddingProfile",
  obj({
    id: str(),
    repository: str(),
    revision: str(),
    quant: str(),
    dims: int(),
    pooling: oneOf(["mean", "cls", "last", "provider"]),
    docTemplate: str(),
    queryTemplate: str(),
    maxInputTokens: int(),
    contextTokens: int(),
  }),
);
export const EmbeddingSetupSettingsSchema = named(
  "EmbeddingSetupSettings",
  obj({
    provider: oneOf(["off", "omlx", "openai"]),
    baseUrl: str(),
    apiModel: str(),
    profile: nullable(EmbeddingProfileSchema),
  }),
);
true satisfies Same<Static<typeof EmbeddingSetupSettingsSchema>, EmbeddingSetupSettings>;
export const SaveEmbeddingSetupSettingsSchema = obj({
  provider: oneOf(["off", "omlx", "openai"]),
  baseUrl: str(),
  apiModel: str(),
  profile: nullable(EmbeddingProfileSchema),
  advanced: opt(obj({ docTemplate: opt(str()), queryTemplate: opt(str()), contextTokens: opt(int()) })),
  apiKey: opt(str()),
});
true satisfies Same<Static<typeof SaveEmbeddingSetupSettingsSchema>, SaveEmbeddingSetupSettings>;
export const CheckEmbeddingSetupResponseSchema = obj({ ok: lit(true), dims: int() });
true satisfies Same<Static<typeof CheckEmbeddingSetupResponseSchema>, CheckEmbeddingSetupResponse>;

const embeddingErrors = '"unavailable" (no gateway), "bad_request"';
export const embeddingSetupRoute = defineRoute({
  method: "GET",
  path: "/api/embedding/setup",
  tag: "embedding",
  summary: "The embedding connection Memory search uses, without its key; null when the gateway has none.",
  description: 'Errors: "unavailable".',
  response: nullable(EmbeddingSetupSettingsSchema),
});
export const saveEmbeddingSetupRoute = defineRoute({
  method: "POST",
  path: "/api/embedding/setup",
  tag: "embedding",
  summary: "Save the embedding connection and re-index Memory search with it.",
  description: `Errors: ${embeddingErrors}, "setup_busy" (a save is already running), "embedding_failed".`,
  body: SaveEmbeddingSetupSettingsSchema,
  response: EmbeddingSetupSettingsSchema,
});
export const checkEmbeddingSetupRoute = defineRoute({
  method: "POST",
  path: "/api/embedding/check",
  tag: "embedding",
  summary: "Test an embedding connection exactly as entered, saving nothing.",
  description: `Errors: ${embeddingErrors}, "embedding_failed" (the model answered with other dimensions than the profile).`,
  body: SaveEmbeddingSetupSettingsSchema,
  response: CheckEmbeddingSetupResponseSchema,
});

export const settingsRoutes = [
  createAgentRoute,
  updateAgentRoute,
  deleteAgentRoute,
  agentInstructionsRoute,
  modelsRoute,
  modelSettingsRoute,
  updateModelSettingsRoute,
  titleSettingsRoute,
  updateTitleSettingsRoute,
  memoryExtractionRoute,
  updateMemoryExtractionRoute,
  firstTimeSetupRoute,
  updateFirstTimeSetupRoute,
  behaviorSettingsRoute,
  updateBehaviorSettingsRoute,
  contextSettingsRoute,
  updateContextSettingsRoute,
  timeZoneRoute,
  updateTimeZoneRoute,
  backupSettingsRoute,
  updateBackupSettingsRoute,
  backupPasswordRoute,
  backupRepositoryRoute,
  forgetBackupRepositoryRoute,
  runBackupRoute,
  storageSettingsRoute,
  updateStorageSettingsRoute,
  sandboxNetworkRoute,
  updateSandboxNetworkRoute,
  providersRoute,
  saveProviderRoute,
  removeProviderRoute,
  scanProviderModelsRoute,
  scanProviderLimitsRoute,
  setAudioInputRoute,
  checkAudioInputRoute,
  checkImageModelRoute,
  imageSettingsRoute,
  updateImageSettingsRoute,
  voiceSettingsRoute,
  updateVoiceSettingsRoute,
  searchStatusRoute,
  searchSettingsRoute,
  saveSearchSettingsRoute,
  fetchSettingsRoute,
  saveFetchSettingsRoute,
  openAiOAuthStartRoute,
  openAiOAuthStatusRoute,
  openAiOAuthCallbackRoute,
  openAiOAuthCancelRoute,
  codexImagesStatusRoute,
  codexImagesSignInRoute,
  codexImagesCancelRoute,
  codexImagesSignOutRoute,
  embeddingSetupRoute,
  saveEmbeddingSetupRoute,
  checkEmbeddingSetupRoute,
];
