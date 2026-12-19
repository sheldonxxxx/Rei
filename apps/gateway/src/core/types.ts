import type { Logger } from "@rei/logging";
import type {
  CallerBudget,
  GatewayCallRecord,
  GatewayCallsSummary,
  GatewayUsageResponse,
  ProviderConnection,
  SaveProviderConnectionRequest,
  ScanProviderModelsRequest,
  ScanProviderModelsResponse,
} from "@rei/protocol";
import type { Redactor } from "./redact.ts";
import type { SearchDeps } from "./search/service.ts";
import type { SecretStore } from "./secrets.ts";
import type { UpstreamRule } from "./upstream.ts";

/** Why a real token could not be produced. `code` is stable and is what the control plane sees. */
export class TokenError extends Error {
  readonly code: "not_signed_in" | "credential_refresh_failed" | "credential_error";
  constructor(code: TokenError["code"], message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.code = code;
  }
}

/** Holds the real credential. The proxy core only ever sees the bearer string for the next request. */
export interface TokenSource {
  /** The real bearer token for the upstream; refreshes first when it is about to expire (single flight). */
  accessToken(providerId?: string): Promise<string>;
  status(): Promise<{ signedIn: boolean; accessExpiresInS: number | null }>;
}

export interface ProviderManager {
  list(): Promise<ProviderConnection[]>;
  scanModels(input: ScanProviderModelsRequest): Promise<ScanProviderModelsResponse>;
  save(input: SaveProviderConnectionRequest): Promise<ProviderConnection>;
  remove(id: string): Promise<void>;
  /** Turns one model's audio-input flag on or off (chat providers only). */
  setAudioInput(id: string, model: string, enabled: boolean): Promise<ProviderConnection>;
  token(id: string): Promise<string>;
  decisionEndpoint(id: string): Promise<{ connection: ProviderConnection; key: string } | undefined>;
  upstreams(): Promise<UpstreamRule[]>;
  startOpenAiOAuth(): Promise<{ authorizationUrl: string }>;
  submitOpenAiOAuthCallback(url: string): Promise<void>;
  openAiOAuthStatus(): { pending: boolean; authorizationUrl?: string; error?: string };
  cancelOpenAiOAuth(): void;
}

export interface CodexImagesSignInStatus {
  enabled: boolean;
  signedIn: boolean;
  pending: boolean;
  userCode?: string;
  verificationUrl?: string;
  error?: string;
}

/** Codex Images sign-in from the web app: a device-code attempt the gateway runs and remembers. */
export interface CodexImagesSetup {
  status(): Promise<CodexImagesSignInStatus>;
  start(): Promise<{ userCode: string; verificationUrl: string }>;
  cancel(): void;
  signOut(): Promise<void>;
}

export interface CallLog {
  insert(record: GatewayCallRecord): void;
  recordRefusal(caller: string, code: string, at: number): void;
  /** One caller's records for a step, oldest first. */
  byStep(stepId: string, caller: string): GatewayCallRecord[];
  /** Newest first; every caller's unless one is named. */
  recent(limit: number, caller?: string): GatewayCallRecord[];
  summary(sinceMs: number): GatewayCallsSummary["rows"];
  /** Permanent daily usage counters for an inclusive UTC date range (`YYYY-MM-DD`). */
  usage(from: string, to: string, caller?: string): GatewayUsageResponse;
  /** ISO UTC timestamp of the earliest tracked gateway usage. */
  trackingSince(): string;
  /** When each caller's newest record started. */
  lastUsed(): Map<string, number>;
  /** An online copy of the database into `file`. Absent from stores that are not files (tests). */
  backupTo?(file: string): Promise<void>;
}

export interface GatewayDeps {
  /** Rei's own caller token (REI_STANDIN): the control plane presents it, and it carries every scope. */
  standin: string;
  /** Caps for Rei's own caller (GATEWAY_REI_BUDGET). Unset means no caps. */
  reiBudget?: CallerBudget;
  /** The longest a call that holds a capped slot may run before it is cut. Default 10 minutes. */
  cappedCallMaxMs?: number;
  setupSearch?: {
    read(): Promise<import("@rei/protocol").SearchSetupSettings>;
    save(input: import("@rei/protocol").SaveSearchSetupSettings): Promise<import("@rei/protocol").SearchSetupSettings>;
  };
  /** The Codex Images renderer (the separate OpenAI sign-in); `codex/gpt-image-2` on POST /images. */
  codexImages?: import("./images.ts").ImageRender;
  /** Test seam: how the Gemini image adapter waits between retries of a 503. */
  imageSleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** The ceiling of one image call. Default 300 s. */
  imageTimeoutMs?: number;
  codexImagesSetup?: CodexImagesSetup;
  embedding?: import("./embedding.ts").EmbeddingRoute;
  tokens: TokenSource;
  providers?: ProviderManager;
  calls: CallLog;
  /** Models found by the last probe. */
  models: () => string[];
  version: string;
  upstreams: readonly UpstreamRule[];
  redactor: Redactor;
  /** Structured service log (ADR 0003): ids, counts and codes only. The gateway redacts string fields before writing. */
  log: Logger;
  fetch?: typeof fetch;
  /** Web search providers (POST /search). Without it the endpoint answers 503 search_unavailable. */
  search?: SearchDeps;
  /** The shared reader (POST /read is handed to it, with the caller's id). Without it the endpoint answers 503 read_unavailable. */
  reader?: { url: string; timeoutMs?: number };
  /** Check the local resolution before sending a hostname to an external fetch provider. */
  isPublicReadHost?(host: string, signal: AbortSignal): Promise<boolean>;
  /** What `GET /backup` returns: the gateway's own state as files. Without it the endpoint answers 503 backup_unavailable. */
  backup?: () => Promise<import("./backup.ts").GatewayBackup>;
  /** Where MCP connectors and the VAPID key are kept. Without it /mcp/* and /notify/* answer 503. */
  secrets?: SecretStore;
  /** MCP connectors and the notification senders. */
  mcp?: {
    /** Hostnames allowed over plain http and exempt from the public-host rule (tests, a local MCP server). */
    devHosts?: readonly string[];
    callTimeoutMs?: number;
    maxTotalTimeoutMs?: number;
    /** Node host injects a long-wait fetch; tests keep the Web fetch seam. */
    fetch?: typeof fetch;
  };
  /** VAPID `sub` claim for Web Push (a mailto: or https: URL). */
  vapidSubject?: string;
  fcm?: import("./notify/fcm.ts").FcmSender;
  /** Test seam for the Web Push encryption (fixed sender key and salt); never set in production. */
  pushEncrypt?: import("./notify/webpush.ts").EncryptOptions;
  /** Wait for response headers (connect + request + first reply). Default 30 s. */
  connectTimeoutMs?: number;
  /**
   * The header wait for a model call (POST /v1/chat/completions, /v1/responses or /v1/messages): a reasoning model can
   * take minutes before its first event, so this is longer than the general connect limit. Default 5 minutes.
   */
  modelHeaderTimeoutMs?: number;
  /**
   * The longest silence between two body chunks of a model call. Default 15 minutes, opencode's chunk limit; a
   * reasoning model can think for a long time after its headers. Other calls keep `idleTimeoutMs`.
   */
  modelIdleTimeoutMs?: number;
  /**
   * For calls to a transcription provider: the wait for response headers, the longest silence between two body chunks
   * and, for a call that holds a capped slot, its ceiling (in place of `cappedCallMaxMs`). Default 15 minutes.
   */
  transcriptionTimeoutMs?: number;
  /** Maximum silence between two body chunks. Default 60 s. */
  idleTimeoutMs?: number;
  /** Request body limit in bytes. Default 64 MiB. */
  maxBodyBytes?: number;
  now?: () => number;
}
