// Contract between a caller and the policy gateway (D30, docs/adr/0018). The gateway is the only holder of provider
// credentials. It serves several callers: the control plane is the caller `rei`, and other services can be given
// their own caller token (docs/gateway-callers.md). A caller token is a credential: it is what authorizes a call, not
// the network the call arrives on.
//
// LLM proxy: `${GATEWAY_URL}/v1/...` mirrors the upstream OpenAI API path for path (pi-ai's openai provider calls
// https://api.openai.com/v1 for both API keys and a ChatGPT sign-in). The control plane keeps the model's catalogue base URL
// and redirects requests with pi-ai's `fetch` option (changing baseUrl breaks ChatGPT sign-in). Requests carry:
//   Authorization: Bearer <caller token> replaced by the real token; an unknown token gets 401 "bad_token", a token
//                                        without the route's scope 403 "route_not_allowed"
//   x-rei-step-id: <step id>          links the gateway's call record to the trace step
//   x-rei-upstream: <original URL>    the URL pi-ai meant to call; the gateway only forwards to allowlisted hosts.
//                                     Optional: without it the gateway derives the URL from the provider and the path
//   x-rei-provider-id: <provider id>  which connected provider to use (default openai)
// The response body is passed through unchanged (SSE included). Gateway errors are JSON `{ error: ErrorInfo }`.
export const STEP_ID_HEADER = "x-rei-step-id";
export const UPSTREAM_HEADER = "x-rei-upstream";
export const PROVIDER_HEADER = "x-rei-provider-id";

/**
 * OpenCode Go's OpenAI-compatible base URL (docs: opencode.ai/docs/console/go). Go serves the same coding models
 * through Console, so Rei treats it as a preset for a custom endpoint with a fixed URL and either wire API: its open
 * models use Chat Completions, its GPT models use Responses.
 * Requests must also carry `x-opencode-session`. The control plane sends its chat id; the gateway fills in a per-call
 * id for any other caller that sends none (see gateway-fetch and the gateway's proxy).
 */
export const OPENCODE_GO_BASE_URL = "https://opencode.ai/inference/go/openai/v1";

/** GET /status (open, on the internal listener only; never returns a token or account secret). */
export interface GatewayStatus {
  /** True when a ChatGPT credential is stored. */
  signedIn: boolean;
  /** Seconds until the access token expires; refresh happens automatically before that. */
  accessExpiresInS: number | null;
  /** Model providers with a usable connection: a custom OpenAI-compatible endpoint, or a saved key or sign-in. Never a key. Omitted by older gateways. */
  providers?: { id: string; name: string; kind: ProviderConnection["kind"] }[];
  /** Models this login can use, as found by a probe (the models endpoint is empty for ChatGPT tokens). */
  models: string[];
  version: string;
  /** Web search (POST /search), for the onboarding CLI. Never a key; `configured` is whether the provider could answer now. */
  search: {
    /** In the order the gateway tries them. */
    providers: {
      id: SearchProviderId;
      configured: boolean;
      limitedUntil: number | null;
    }[];
    /** The SearXNG base URL in use (bundled or external; it never holds credentials), or null when SearXNG is off. */
    searxngUrl: string | null;
  };
}

/** The non-secret web-search setup state exposed to the signed-in control plane. */
export type GatewaySearchStatus = GatewayStatus["search"];

/** Search readiness safe to show in the signed-in Rei interface. */
export interface WebSearchSetupStatus {
  providers: Pick<GatewaySearchStatus["providers"][number], "id" | "configured">[];
}

/**
 * Context and output limits for one model, as the provider reported them in its model list. Absent means the provider
 * did not say; the user can still enter a value in Settings → Models.
 */
export interface ModelLimits {
  contextWindow?: number;
  maxTokens?: number;
}

/** Provider credentials never leave the gateway; this is the redacted summary exposed to Settings. */
export interface ProviderConnection {
  id: string;
  name: string;
  kind: ProviderKind;
  auth: "oauth" | "api_key";
  connected: boolean;
  baseUrl?: string;
  /** Which OpenAI wire API a custom endpoint speaks. Omitted means Chat Completions. */
  api?: CustomEndpointApi;
  decisionApi?: DecisionEndpointApi;
  /**
   * Model IDs that accept audio as `input_audio` parts, set by the owner. Chat providers (`openai`,
   * `openai-compatible`, `gemini`) can have them; callers find them at GET /transcription/models and Rei uses them
   * to inject inline audio in chats.
   */
  audioInput?: string[];
  models: string[];
  /** A Gemini connection's image models, called through the gateway's POST /images (never a chat model). */
  imageModels?: string[];
  /** Limits the provider reported per model id (detected by the last scan). */
  modelInfo?: Record<string, ModelLimits>;
  /** Set on a save response: model IDs that were dropped while in use, and the ID that now stands in for each. */
  replacedModels?: { from: string; to: string }[];
}

/**
 * What a connection is for. `openai`, `openai-compatible` and `gemini` are chat providers: only they appear in Rei's
 * model pickers. `gemini` is one Google AI Studio key for chat (Google's OpenAI-compatible Chat Completions), audio
 * input and images (Google's Interactions API, docs/adr/0030). `decision` answers POST /v1/systemone. `transcription`
 * is a speech-to-text endpoint that outside callers use through the gateway (docs/adr/0028); Rei never runs it as a
 * chat model.
 */
export type ProviderKind = "openai" | "openai-compatible" | "gemini" | "decision" | "transcription";

/** Google AI Studio's API base. A Gemini connection's chat goes to `${base}/openai`, its images to `${base}/interactions`. */
export const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

/** The upstream paths a Gemini connection may be proxied on, after `/v1`. Anything else is `wrong_provider_type`. */
export const GEMINI_CHAT_PATHS = [
  { method: "POST", path: "/v1/chat/completions" },
  { method: "GET", path: "/v1/models" },
] as const;

/**
 * True for a connection whose models may be flagged for audio input: any chat provider (`openai`,
 * `openai-compatible` with Chat Completions or Responses, or `gemini`).
 */
export function takesAudioInput(connection: Pick<ProviderConnection, "kind">): boolean {
  return isChatProviderKind(connection.kind);
}

/**
 * Maintained OpenAI chat choices, newest first. Used when an `openai` connection leaves its `models` list empty so
 * Rei, Settings, and the gateway share the same curated list.
 */
export const OPENAI_KNOWN_MODELS: readonly string[] = [
  "gpt-6.3-astra",
  "gpt-6.2-sol",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-6-sol",
  "gpt-6-astra",
  "gpt-6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
];

/** True for the kinds Rei itself can run as chat models. */
export function isChatProviderKind(kind: ProviderKind): kind is "openai" | "openai-compatible" | "gemini" {
  return kind === "openai" || kind === "openai-compatible" || kind === "gemini";
}

/** The OpenAI-compatible API a custom endpoint is called with. */
export type CustomEndpointApi = "chat" | "responses";
export type DecisionEndpointApi = "systemone" | "cloudflare";
/**
 * How a model that takes audio is called. `transcriptions`: a transcription connection, through the OpenAI audio API
 * (POST /audio/transcriptions, multipart). `chat`: a Chat Completions or Gemini model flagged for audio input,
 * through Chat Completions with `input_audio` content parts. `responses`: an OpenAI or custom Responses model
 * flagged for audio input, through Responses with `input_audio` content parts.
 */
export type TranscriptionApi = "transcriptions" | "chat" | "responses";

/** The upstream paths a transcription connection may be called on, after `/v1`. Anything else is `wrong_provider_type`. */
export const TRANSCRIPTION_PATHS = [
  { method: "POST", path: "/v1/audio/transcriptions" },
  { method: "GET", path: "/v1/models" },
] as const;

/** One model that takes audio. `id` is what a caller stores; `api` says which request shape it takes. */
export interface TranscriptionModel {
  /** `<provider id>/<model id>`. */
  id: string;
  provider: string;
  providerName: string;
  model: string;
  api: TranscriptionApi;
}
/**
 * GET /transcription/models (scope `models`, on both listeners): every transcription connection's models
 * (`transcriptions`) and every chat model flagged for audio input (`chat` or `responses`).
 */
export interface TranscriptionModelsResponse {
  models: TranscriptionModel[];
}

export const SYSTEM_ONE_PATH = "/v1/systemone";
export const CLOUDFLARE_DECISION_MODELS = [
  "@cf/cloudflare/clef",
  "@cf/cloudflare/clef-flash",
  "@cf/cloudflare/clef-omni",
] as const;

export type DecisionQuestion =
  | { type: "noul"; instructions: string; criteria?: { true?: string | null; false?: string | null } }
  | { type: "choice"; instructions: string; criteria: Record<string, string | null> }
  | { type: "score"; instructions: string; criteria: string[] };

export interface DecisionRequest {
  model: string;
  state: string | Record<string, unknown> | unknown[];
  questions: Record<string, DecisionQuestion>;
}

export type DecisionAnswer =
  | { type?: "noul"; noul: number }
  | { type?: "choice"; choice: string; probabilities: Record<string, number>; confidence?: number }
  | { type?: "score"; score: number; probabilities: Record<string, number>; confidence?: number };

export interface DecisionResponse {
  answers: Record<string, DecisionAnswer>;
  model?: string;
  usage?: { input_tokens?: number; output_tokens?: number };
}

/** Turns one model's audio-input flag on or off. */
export interface SetAudioInputRequest {
  model: string;
  enabled: boolean;
}
/** Sends a short generated clip to one model. */
export interface CheckAudioInputRequest {
  model: string;
}
/**
 * The result of an audio check. `ok`: the endpoint answered 2xx with a reply, so the flag is now on. This is a smoke
 * check: an endpoint that ignores audio still passes. `message` is the reply, or what went wrong.
 */
export interface CheckAudioInputResponse {
  ok: boolean;
  message: string;
  connection: ProviderConnection;
}

export interface ProviderConnectionsResponse {
  connections: ProviderConnection[];
}
export interface ScanProviderModelsRequest {
  id?: string;
  baseUrl: string;
  apiKey?: string;
  /** `gemini` scans Google's native model list; anything else (or omitted) an OpenAI-compatible `/models`. */
  kind?: ProviderKind;
}
export interface ScanProviderModelsResponse {
  /** The models to save as chat models. For Gemini, only the likely chat models (preselected). */
  models: string[];
  /** Gemini only: the likely image models (IDs containing `image` or `banana`), preselected. */
  imageModels?: string[];
  /** Gemini only: models the scan found but did not preselect (speech, music, robotics, computer use). */
  otherModels?: string[];
  /** Limits the endpoint reported, keyed by model id. Only models that reported a limit appear. */
  modelInfo?: Record<string, ModelLimits>;
}

export interface SaveProviderConnectionRequest {
  id?: string;
  name: string;
  kind: ProviderKind;
  auth?: "oauth" | "api_key";
  apiKey?: string;
  baseUrl?: string;
  /** Only used for custom endpoints; omitted or "chat" means Chat Completions. */
  api?: CustomEndpointApi;
  decisionApi?: DecisionEndpointApi;
  /** Omitted: the stored flags are kept for models that are still listed. Refused for non-chat providers. */
  audioInput?: string[];
  models?: string[];
  /** Gemini connections only: the image models. Omitted: the stored list is kept. */
  imageModels?: string[];
  /** The limits from the last scan. Omitted: the stored limits are kept for models that are still listed. */
  modelInfo?: Record<string, ModelLimits>;
}

// ---- images (docs/images.md, docs/adr/0030) -------------------------------------------------------------------------

export const IMAGE_ASPECT_RATIOS = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"] as const;
export type ImageAspectRatio = (typeof IMAGE_ASPECT_RATIOS)[number];
export const IMAGE_RESOLUTIONS = ["1K", "2K", "4K"] as const;
export type ImageResolution = (typeof IMAGE_RESOLUTIONS)[number];
export const IMAGE_FORMATS = ["png", "jpeg", "webp"] as const;
export type ImageFormat = (typeof IMAGE_FORMATS)[number];
export const IMAGE_BACKGROUNDS = ["auto", "opaque", "transparent"] as const;
export type ImageBackground = (typeof IMAGE_BACKGROUNDS)[number];
export const IMAGE_QUALITIES = ["auto", "low", "medium", "high"] as const;
export type ImageQuality = (typeof IMAGE_QUALITIES)[number];

/** Provider-neutral image options. An option left out is the provider's own default. */
export interface ImageOptions {
  aspectRatio?: ImageAspectRatio;
  resolution?: ImageResolution;
  format?: ImageFormat;
  background?: ImageBackground;
  quality?: ImageQuality;
}
/** An option the provider could not apply, and why; the agent reports it instead of claiming the option was used. */
export interface ImageOptionNotApplied {
  option: keyof ImageOptions;
  reason: string;
}

/** The Codex Images model: the separate OpenAI sign-in. Its provider id is `codex`. */
export const CODEX_IMAGE_PROVIDER = "codex";
export const CODEX_IMAGE_MODEL = "codex/gpt-image-2";

/** POST /images (Rei-only listener): one image per call. `model` is `<provider id>/<model id>`. */
export interface ImageRequest {
  model: string;
  prompt: string;
  /** Up to five PNG, JPEG, WebP or GIF images, at most 20 MiB in all; any reference makes the call an edit. */
  references?: { type: string; base64: string }[];
  options?: ImageOptions;
}
export interface ImageResponse {
  image: string;
  mimeType: string;
  /** The options as the provider used them. */
  applied: ImageOptions;
  notApplied: ImageOptionNotApplied[];
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number } | null;
}
/** One image model. `id` is what Settings stores; `edits` says whether it takes reference images. */
export interface ImageModel {
  id: string;
  provider: string;
  providerName: string;
  model: string;
  edits: boolean;
}
/** GET /image/models (Rei-only listener): Codex while its credential is saved, and every Gemini connection's image models. */
export interface ImageModelsResponse {
  models: ImageModel[];
}
/** Makes one real 1K generation with a Gemini image model (billed). */
export interface CheckImageModelRequest {
  model: string;
}
/** `ok`: an image came back (`image`, base64, with `mimeType`). Otherwise `message` says why, redacted. */
export interface CheckImageModelResponse {
  ok: boolean;
  message: string;
  image?: string;
  mimeType?: string;
}

// ---- voice input (live streaming + batch transcription) -------------------------------------------------------------

/** Default Gemini Live streaming transcription model (`v1beta` BidiGenerateContent). */
export const GEMINI_LIVE_TRANSCRIBE_MODEL = "gemini-transcribe-live-1";
export const VOICE_MODES = ["smart", "verbatim"] as const;
export type VoiceMode = (typeof VOICE_MODES)[number];
export const VOICE_MODEL_APIS = ["gemini-live", "transcriptions", "chat", "responses"] as const;
export type VoiceModelApi = (typeof VOICE_MODEL_APIS)[number];
export const VOICE_ERROR_CODES = [
  "not_configured",
  "provider_error",
  "rate_limited",
  "timeout",
  "audio_too_long",
  "bad_request",
] as const;
export type VoiceErrorCode = (typeof VOICE_ERROR_CODES)[number];
/** Close code sent when a voice WebSocket handshake is rejected (matches LIVE_CLOSE_DENIED). */
export const VOICE_CLOSE_DENIED = 4401;

/** One model available for voice input dictation. `id` is `<provider id>/<model id>`. */
export interface VoiceModel {
  id: string;
  provider: string;
  providerName: string;
  model: string;
  api: VoiceModelApi;
  streaming: boolean;
  supportsSmart: boolean;
}
/** GET /voice/models (Rei-only listener): streaming live models first, then batch fallback models. */
export interface VoiceModelsResponse {
  models: VoiceModel[];
}

/** Client → control plane WebSocket control messages (`/api/voice/transcribe`). Audio travels as binary PCM16 frames. */
export type VoiceClientMessage =
  | {
      type: "start";
      sampleRate: number;
      channels: 1;
      encoding: "pcm_s16le";
      mode?: VoiceMode;
      language?: string;
      sessionId?: string;
    }
  | { type: "stop" }
  | { type: "cancel" };

/** Control plane → client (and gateway → control plane) WebSocket JSON events. */
export type VoiceServerMessage =
  | { type: "ready"; provider: string; model: string; streaming: boolean; mode: VoiceMode }
  | { type: "interim"; text: string }
  | { type: "final"; text: string; language?: string; durationMs: number }
  | { type: "error"; code: VoiceErrorCode; message: string; retryable: boolean };

/** Control plane → gateway internal WebSocket start payload (`/voice/transcribe`). */
export interface GatewayVoiceStart {
  type: "start";
  model: string;
  sampleRate: number;
  channels: 1;
  encoding: "pcm_s16le";
  mode: VoiceMode;
  language?: string;
  vocabulary?: string[];
}

/**
 * One record per proxied call, kept in the gateway's own store. GET /calls?stepId=... (admin scope) returns a bare
 * JSON array of the requesting caller's records, oldest first; without stepId it returns the newest (?limit=, default
 * 100; ?caller= filters).
 */
export interface GatewayCallRecord {
  /** The caller that made the call. Records written before callers existed read back as `rei`. */
  caller: string;
  /** What the call counted against: a model provider id, `search`, `embedding` or `mcp`. Null on older records. */
  provider: string | null;
  stepId: string | null;
  model: string | null;
  startedAt: number;
  firstByteMs: number | null;
  totalMs: number | null;
  status: number;
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number } | null;
  /**
   * Rate-limit or usage-limit details the upstream reported, if any (pi-ai never surfaces response headers). Only
   * allowlisted limit headers with short values are kept; the response body never is (ADR 0003).
   */
  limit: { resetsInSeconds: number | null; code: GatewayLimitCode; headers: Record<string, string> } | null;
  /** What failed, as a code only: messages are not stored (ADR 0003). */
  error: { code: string } | null;
}

/** Which kind of limit the upstream reported. */
export type GatewayLimitCode = "usage_limit" | "rate_limit";

// ---- Callers (admin scope; docs/gateway-callers.md) ---------------------------------------------------------------

export const GATEWAY_CALLER_SCOPES = [
  "models",
  "decisions",
  "search",
  "embeddings",
  "read",
  "read-local",
  "admin",
] as const;
export type GatewayCallerScope = (typeof GATEWAY_CALLER_SCOPES)[number];

/** A caller's budget: how many calls it may have in flight at once. A cap is a whole number, or null for no cap. */
export interface CallerBudget {
  /** Model calls per provider id. 0 means the caller may not use that provider. */
  providers: Record<string, number | null>;
  /** Model calls to a provider that `providers` does not list. */
  defaultProvider: number | null;
  /** POST /search. */
  search: number | null;
  /** /embedding/*. */
  embeddings: number | null;
  /** POST /read. */
  reads: number | null;
}

/** GET /callers → `{ callers }`. Never a token or a hash. */
export interface GatewayCaller {
  id: string;
  /** A label for people; never logged. */
  note: string;
  scopes: GatewayCallerScope[];
  budget: CallerBudget;
  /** `environment`: Rei's own caller, whose token is REI_STANDIN. `store`: created through POST /callers. */
  source: "environment" | "store";
  /** The first 12 hex characters of each working token's SHA-256. Empty for `rei` and for a revoked caller. */
  fingerprints: string[];
  createdAt: number | null;
  rotatedAt: number | null;
  revokedAt: number | null;
  /** When the token from before the last rotation stops working; null when there is none. */
  graceUntil: number | null;
  /** Start of the caller's newest call record; null when it has none. */
  lastUsedAt: number | null;
}
/** POST /callers. `budget` may hold any subset of the fields. */
export interface GatewayCallerCreate {
  id: string;
  note?: string;
  scopes?: Exclude<GatewayCallerScope, "admin">[];
  budget?: Partial<CallerBudget>;
}
/** POST /callers (201) and POST /callers/:id/rotate (`{ graceSeconds? }`). The only responses that carry a token. */
export interface GatewayCallerCreated {
  caller: GatewayCaller;
  token: string;
}
/** GET /calls/summary?since=<ms> (default: the last 24 hours). */
export interface GatewayCallsSummary {
  since: number;
  rows: {
    caller: string;
    provider: string | null;
    calls: number;
    ok: number;
    /** Calls the upstream answered with a rate or usage limit. */
    upstreamLimited: number;
    errors: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
  }[];
  /** Calls the gateway refused because of a budget. Counted in memory since `refusalsSince`; never call records. */
  refusals: { caller: string; code: string; count: number }[];
  refusalsSince: number;
}

/** Aggregated model usage counters from the gateway's permanent daily rollups. */
export interface GatewayModelUsage {
  /** Sums over calls with token reports. Null if calls exist but none reported tokens; zero for an empty bucket. */
  inputTotal: number | null;
  inputCached: number | null;
  inputUncached: number | null;
  outputTotal: number | null;
  totalProcessed: number | null;
  /** Cached share of input over calls with token reports; null when inputTotal is null or 0. */
  cacheHitPercent: number | null;
  calls: number;
  callsReported: number;
  callsUnreported: number;
  ok: number;
  errors: number;
  upstreamLimited: number;
}

export interface GatewayUsageModelRow extends GatewayModelUsage {
  provider: string;
  model: string;
}

export interface GatewayUsageCallerRow {
  caller: string;
  inputTotal: number | null;
  inputCached: number | null;
  outputTotal: number | null;
  modelCalls: number;
  searchCalls: number;
  embeddingCalls: number;
  readCalls: number;
  errors: number;
  upstreamLimited: number;
  refusals: number;
}

export interface GatewayUsageServiceRow {
  provider: string;
  calls: number;
  ok: number;
  errors: number;
  averageMs: number | null;
}

export interface GatewayUsageRefusal {
  code: string;
  count: number;
}

export interface GatewayUsageError {
  code: string;
  count: number;
}

export interface GatewayEmbeddingsUsage {
  calls: number;
  ok: number;
  errors: number;
  inputTokens: number | null;
  averageMs: number | null;
}

export interface GatewayReadsUsage {
  calls: number;
  ok: number;
  errors: number;
  averageMs: number | null;
}

/** GET /usage?from=YYYY-MM-DD&to=YYYY-MM-DD[&caller=<id>] (admin scope). Days are UTC. */
export interface GatewayUsageResponse {
  trackingSince: string;
  from: string;
  to: string;
  caller: string | null;
  models: {
    summary: GatewayModelUsage;
    byModel: GatewayUsageModelRow[];
  };
  /** Per-caller rows when caller is null (All view); empty otherwise. */
  byCaller: GatewayUsageCallerRow[];
  search: {
    calls: number;
    ok: number;
    errors: number;
    averageMs: number | null;
    byProvider: GatewayUsageServiceRow[];
  };
  embeddings: GatewayEmbeddingsUsage;
  reads: GatewayReadsUsage;
  refusals: GatewayUsageRefusal[];
  errorBreakdown: GatewayUsageError[];
}

// ---- MCP connectors and notification senders. All routes need the admin scope (Rei's
// token); errors are `{ error: { code, message } }`. The gateway holds MCP tokens, OAuth client registrations and VAPID
// keys; none of them is ever returned.

export const GMAIL_MCP_URL = "https://gmailmcp.googleapis.com/mcp/v1";

export type ConnectorAuth = "oauth" | "token" | "none";
export type ConnectorStatus = "connected" | "needs_auth" | "error";

/** GET /mcp/connectors → `{ connectors }`; POST (`{ name, url, token? }`) and PATCH (`{ name?, token?: string | null }`) → `{ connector }`. */
export interface GatewayConnector {
  /** `con_` + random. */
  id: string;
  name: string;
  /** The MCP server's Streamable HTTP endpoint; https (http only for hosts in the gateway's dev allowlist). */
  url: string;
  auth: ConnectorAuth;
  tokenHeader?: string;
  status: ConnectorStatus;
  /** Why `status` is not `connected` (already redacted); null otherwise. */
  error: string | null;
  /** From the last tool listing; null until there was one. */
  toolCount: number | null;
  createdAt: number;
}

/** POST /mcp/connectors/:id/oauth/start `{ redirectUri, clientId?, clientSecret? }` → `{ authorizationUrl }`. The client ID fields are for servers without Dynamic Client Registration. */
export interface McpOAuthStartRequest {
  redirectUri: string;
  clientId?: string;
  clientSecret?: string;
}
export interface McpOAuthStartResponse {
  authorizationUrl: string;
}
/** POST /mcp/oauth/callback `{ state, code, iss? }` → `{ connector }`. */
export interface McpOAuthCallbackRequest {
  state: string;
  code: string;
  iss?: string;
}

export interface McpToolInfo {
  name: string;
  title: string | null;
  description: string;
  inputSchema: object;
  outputSchema?: object;
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
}
/** GET /mcp/connectors/:id/tools[?refresh=1]. Cached per connector (the server's `ttlMs`, else 10 minutes). */
export interface McpToolsResponse {
  tools: McpToolInfo[];
  fetchedAt: number;
}
/** POST /mcp/connectors/:id/call `{ tool, arguments, expected, stepId? }`. A tool that failed answers 200 with `isError: true`. */
export interface McpCallRequest {
  expected: {
    connector: Pick<GatewayConnector, "id" | "name" | "url" | "auth" | "tokenHeader" | "status" | "createdAt">;
    tool: McpToolInfo;
  };
  tool: string;
  arguments?: Record<string, unknown>;
  stepId?: string;
  /** Opt in to stateless, one-time provider confirmations. */
  formConfirmations?: boolean;
  confirmationId?: string;
}

export const MCP_CONFIRMATION_OPERATION = "confirm_mcp_form";

/** Gateway defaults for one MCP tool call: idle wait and total ceiling including progress. */
export const DEFAULT_MCP_IDLE_TIMEOUT_MS = 300_000;
export const DEFAULT_MCP_MAX_TOTAL_TIMEOUT_MS = 600_000;

/** SDK call options shared by gateway and device MCP calls: progress resets idle time up to the total ceiling. */
export interface McpToolCallOptions {
  timeout: number;
  resetTimeoutOnProgress: true;
  maxTotalTimeout: number;
  onprogress: () => void;
}

export const mcpToolCallOptions = (
  timeout: number = DEFAULT_MCP_IDLE_TIMEOUT_MS,
  maxTotalTimeout: number = DEFAULT_MCP_MAX_TOTAL_TIMEOUT_MS,
): McpToolCallOptions => ({
  timeout,
  resetTimeoutOnProgress: true,
  maxTotalTimeout: Math.max(timeout, maxTotalTimeout),
  onprogress: () => {},
});

/** Stable error codes the gateway and app server share for MCP connector failures. */
export const MCP_ERROR_CODES = {
  timeout: "mcp_timeout",
  requestTimeout: "mcp_request_timeout",
  toolError: "mcp_tool_error",
  connectorUnreachable: "connector_unreachable",
  gatewayUnavailable: "gateway_unavailable",
  gatewayTimeout: "gateway_timeout",
  connectorNotFound: "connector_not_found",
  toolChanged: "tool_changed",
  deviceOffline: "device_offline",
  mcpError: "mcp_error",
  needsAuth: "needs_auth",
} as const;

export interface McpFormConfirmation {
  id: string;
  question: string;
  message: string;
  expiresAt: number;
}

export type McpConnectorCallResult = McpCallResult | { confirmation: McpFormConfirmation };

export interface McpResultMedia {
  type: "image" | "audio" | "resource";
  mimeType: string;
  data?: string;
  text?: string;
  uri?: string;
}
export interface McpCallResult {
  /** Bounded inline media; resource links alone are never fetched automatically. */
  media?: McpResultMedia[];
  isError: boolean;
  /** Text blocks joined, with placeholders for media carried separately; at most 100 KB. */
  text: string;
  structured: unknown | null;
  truncated: boolean;
}

/** Web Push subscription as the browser reports it (`PushSubscription.toJSON()`). */
export interface WebPushSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}
/** GET /notify/webpush/key → `{ publicKey }` (base64url, uncompressed P-256; generated on first use). */
export interface WebPushKeyResponse {
  publicKey: string;
}
/** POST /notify/webpush/send. `payload` is at most 3 KB before encryption. */
export interface WebPushSendRequest {
  subscription: WebPushSubscription;
  payload: string;
  ttl?: number;
  urgency?: "normal" | "high";
  topic?: string;
}
/** `gone` means the push service said 404 or 410: the subscription must be dropped. `status` is 0 when the service was unreachable. */
export type WebPushSendResponse = { ok: true } | { ok: false; gone: boolean; status: number; retryAfterMs?: number };

export const SEARCH_PROVIDER_IDS = [
  "codex-subscription",
  "exa",
  "exa-api",
  "brave",
  "tavily",
  "searxng",
  "tinyfish",
] as const;
export type SearchProviderId = (typeof SEARCH_PROVIDER_IDS)[number];
export interface SearchProviderReadiness {
  id: SearchProviderId;
  configured: boolean;
  limitedUntil: number | null;
  lastError?: string;
}
export interface SearchAttemptSummary {
  provider: SearchProviderId;
  status: "skipped" | "failed" | "empty" | "succeeded";
  reason?: string;
  totalMs: number;
}
export const DEFAULT_SEARCH_MODEL = "gpt-6-luna";

/** Search credentials are write-only; blank keys retain the stored credential. */
export interface SearchSetupSettings {
  providers: SearchProviderId[];
  searxngUrl: string;
  /** Legacy input. API-key search now uses the exa-api provider ID. */
  exaAuth?: "keyless" | "api_key";
  /** Subscription search model; absent in older settings means gpt-6-luna. */
  codexModel?: string;
  /** All rows, including disabled providers, in presentation/priority order. */
  providerOrder?: SearchProviderId[];
  /** Read-only gateway readiness. Credentials and query text are never returned. */
  providerStatus?: SearchProviderReadiness[];
}
export interface SaveSearchSetupSettings extends SearchSetupSettings {
  apiKeys?: Partial<Record<"brave" | "tavily" | "searxng" | "exa" | "tinyfish", string>>;
}
export interface MemorySetupSettings {
  enabled: boolean;
  available: boolean;
  model: string | null;
}

/** Gateway-owned embedding connection. Credentials are write-only. */
export interface EmbeddingSetupSettings {
  provider: "off" | "omlx" | "openai";
  baseUrl: string;
  apiModel: string;
  profile: {
    id: string;
    repository: string;
    revision: string;
    quant: string;
    dims: number;
    pooling: "mean" | "cls" | "last" | "provider";
    docTemplate: string;
    queryTemplate: string;
    maxInputTokens: number;
    contextTokens: number;
  } | null;
}
export interface SaveEmbeddingSetupSettings extends EmbeddingSetupSettings {
  advanced?: { docTemplate?: string; queryTemplate?: string; contextTokens?: number };
  apiKey?: string;
}
/** A passing connection test on the entered values; nothing is saved by it. */
export interface CheckEmbeddingSetupResponse {
  ok: true;
  dims: number;
}

/** A generated cited answer, distinct from search-engine snippets. Indices address text before rendering. */
export interface SearchAnswer {
  text: string;
  citations: { title: string; url: string; start: number; end: number }[];
  sources: { title: string; url: string }[];
  model: string;
  searchCalls: number;
  freshness: "research_preference";
}
