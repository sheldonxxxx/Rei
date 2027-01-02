import { createHash, createPublicKey, randomBytes, verify as verifySignature } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Credential } from "@earendil-works/pi-ai";
import {
  CLOUDFLARE_DECISION_MODELS,
  CODEX_IMAGE_PROVIDER,
  GEMINI_BASE_URL,
  type ModelLimits,
  OPENAI_KNOWN_MODELS,
  OPENCODE_GO_BASE_URL,
  type ProviderConnection,
  type SaveProviderConnectionRequest,
  type ScanProviderModelsRequest,
  type ScanProviderModelsResponse,
  takesAudioInput,
} from "@rei/protocol";
import type { ProviderManager } from "../core/types.ts";
import { baseUrlRule, type UpstreamRule } from "../core/upstream.ts";
import { createPiModels } from "./auth.ts";
import { ensureSecretDir, type FileCredentialStore, getDeviceId, writeAtomicFileSync } from "./credstore.ts";

interface SavedProvider extends Omit<ProviderConnection, "connected"> {
  connected: boolean;
}
const ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/** Models available for audio flagging: an `openai` connection with no explicit list uses the curated list. */
function listedModels(row: Pick<ProviderConnection, "kind" | "models">): readonly string[] {
  return row.kind === "openai" && row.models.length === 0 ? OPENAI_KNOWN_MODELS : row.models;
}

/** A whole token count we accept as a limit; anything else (fractions, zero, huge numbers) is not a limit. */
const MAX_LIMIT = 10_000_000;
function whole(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= MAX_LIMIT ? value : undefined;
}

/** Field names OpenAI-compatible servers use for a model's context window and output cap, most specific first. */
const CONTEXT_FIELDS = [
  "context_length",
  "context_window",
  "max_context_length",
  "max_model_len",
  "max_context_tokens",
  "input_token_limit",
  "inputTokenLimit",
  "max_input_tokens",
] as const;
const OUTPUT_FIELDS = [
  "max_output_tokens",
  "max_completion_tokens",
  "output_token_limit",
  "outputTokenLimit",
  "max_output_length",
] as const;

/** The limits one entry of a provider's model list reports, or undefined when it reports neither. */
function reportedLimits(entry: Record<string, unknown>): ModelLimits | undefined {
  const pick = (fields: readonly string[]): number | undefined => {
    for (const field of fields) {
      const value = whole(entry[field]);
      if (value !== undefined) return value;
    }
    return undefined;
  };
  // OpenCode Go (and OpenAI-style catalogs) nest limits as `limit: { context, output }`.
  const nested = entry.limit && typeof entry.limit === "object" ? (entry.limit as Record<string, unknown>) : undefined;
  const contextWindow = whole(nested?.context) ?? pick(CONTEXT_FIELDS);
  const maxTokens = whole(nested?.output) ?? pick(OUTPUT_FIELDS);
  if (contextWindow === undefined && maxTokens === undefined) return undefined;
  return {
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
  };
}

/** Keeps limits only for models in the list, and only the whole-number fields. */
function keepLimits(raw: Record<string, ModelLimits>, models: string[]): Record<string, ModelLimits> {
  const out: Record<string, ModelLimits> = {};
  for (const id of models) {
    const limits = raw[id];
    if (!limits) continue;
    const contextWindow = whole(limits.contextWindow);
    const maxTokens = whole(limits.maxTokens);
    if (contextWindow === undefined && maxTokens === undefined) continue;
    out[id] = {
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
    };
  }
  return out;
}

/** Model IDs that are images (Nano Banana and the `*-image` models). */
const GEMINI_IMAGE = /image|banana/i;
/** Models with generateContent that are not chat models: speech, music, robotics, computer use. Listed but not ticked. */
const GEMINI_OTHER = /tts|lyria|robotics|computer-use|embedding|native-audio/i;

/** Google's native model list, split into likely chat models, image models and the rest. */
export function splitGeminiModels(data: unknown): {
  models: string[];
  imageModels: string[];
  otherModels: string[];
  modelInfo: Record<string, ModelLimits>;
} {
  const entries =
    data && typeof data === "object" && "models" in data ? (data as { models: unknown }).models : undefined;
  if (!Array.isArray(entries)) throw new Error("Gemini returned an invalid model list.");
  const models: string[] = [];
  const imageModels: string[] = [];
  const otherModels: string[] = [];
  const modelInfo: Record<string, ModelLimits> = {};
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const { name, supportedGenerationMethods: methods } = entry as {
      name?: unknown;
      supportedGenerationMethods?: unknown;
    };
    if (typeof name !== "string" || !Array.isArray(methods) || !methods.includes("generateContent")) continue;
    const id = name.replace(/^models\//, "").trim();
    if (!id || id.length > 100 || /[\r\n\0\s]/.test(id) || seen.has(id)) continue;
    seen.add(id);
    if (GEMINI_IMAGE.test(id)) imageModels.push(id);
    else if (GEMINI_OTHER.test(id)) otherModels.push(id);
    else models.push(id);
    const limits = reportedLimits(entry as Record<string, unknown>);
    if (limits) modelInfo[id] = limits;
  }
  return { models, imageModels, otherModels, modelInfo };
}

function endpointUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (
      (url.protocol !== "https:" && url.protocol !== "http:") ||
      url.username ||
      url.password ||
      /[?#]/.test(url.href)
    )
      throw new Error();
    return url.href.replace(/\/+$/, "");
  } catch {
    throw new Error("Use an HTTP or HTTPS URL without credentials, query parameters or fragments.");
  }
}

interface OpenAiOAuthAttempt {
  url: string;
  state: string;
  nonce: string;
  verifier: string;
  clientId?: string;
  subject?: string;
  timer: ReturnType<typeof setTimeout>;
  controller: AbortController;
  exchanging: boolean;
}

/** Gateway-owned provider metadata and keys. Metadata and credentials are both private files under /data/secret. */
export class FileProviderManager implements ProviderManager {
  readonly #file: string;
  readonly #credentials: FileCredentialStore;
  readonly #models;
  #mutations: Promise<void> = Promise.resolve();
  #oauth: OpenAiOAuthAttempt | undefined;
  #oauthError: string | undefined;
  constructor(file: string, credentials: FileCredentialStore) {
    this.#file = file;
    this.#credentials = credentials;
    this.#models = createPiModels(credentials);
    ensureSecretDir(dirname(file));
  }
  /** Empty only when nothing was saved yet. A file that cannot be read is an error, or the next save would drop its rows. */
  #all(): SavedProvider[] {
    try {
      const rows: unknown = JSON.parse(readFileSync(this.#file, "utf8"));
      if (Array.isArray(rows)) return rows as SavedProvider[];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    }
    throw new Error("The saved provider connections (providers.json) cannot be read, so nothing was changed.");
  }
  #write(rows: SavedProvider[]): void {
    writeAtomicFileSync(this.#file, `${JSON.stringify(rows, null, 2)}\n`);
  }
  async list(): Promise<ProviderConnection[]> {
    return Promise.all(
      this.#all().map(async (row) => ({
        ...row,
        connected:
          row.kind === "openai-compatible" ||
          row.kind === "transcription" ||
          row.decisionApi === "systemone" ||
          !!(await this.#credentials.read(row.id)),
      })),
    );
  }
  #enqueue<T>(task: () => Promise<T>): Promise<T> {
    const update = this.#mutations.then(task);
    this.#mutations = update.then(
      () => {},
      () => {},
    );
    return update;
  }
  save(input: SaveProviderConnectionRequest): Promise<ProviderConnection> {
    return this.#enqueue(() => this.#save(input));
  }
  async #save(input: SaveProviderConnectionRequest): Promise<ProviderConnection> {
    if (
      input.kind !== "openai" &&
      input.kind !== "openai-compatible" &&
      input.kind !== "gemini" &&
      input.kind !== "decision" &&
      input.kind !== "transcription"
    )
      throw new Error("Choose a provider type.");
    const reservedId = input.kind === "openai" ? "openai" : undefined;
    const id = input.id?.trim() || reservedId || crypto.randomUUID().slice(0, 12);
    if (!ID.test(id)) throw new Error("Connection id must use letters, numbers, dashes or underscores.");
    if (reservedId ? id !== reservedId : id === "openai" || id === CODEX_IMAGE_PROVIDER)
      throw new Error("That connection ID is reserved for a built-in provider.");
    const name = input.name.trim();
    if (!name || name.length > 80) throw new Error("Connection name must contain 1 to 80 characters.");
    const previousRow = this.#all().find((row) => row.id === id);
    const models = [...new Set((input.models ?? previousRow?.models ?? []).map((m) => m.trim()).filter(Boolean))];
    if (models.length > 200 || models.some((m) => m.length > 100 || /[\r\n\0]/.test(m)))
      throw new Error("Enter up to 200 valid model ids.");
    const gemini = input.kind === "gemini";
    const imageModels = gemini
      ? [...new Set((input.imageModels ?? previousRow?.imageModels ?? []).map((m) => m.trim()).filter(Boolean))]
      : [];
    if (!gemini && input.imageModels?.length) throw new Error("Only a Gemini provider has image models.");
    if (imageModels.length > 200 || imageModels.some((m) => m.length > 100 || /[\r\n\0]/.test(m)))
      throw new Error("Enter up to 200 valid image model ids.");
    if (gemini ? models.length === 0 && imageModels.length === 0 : input.kind !== "openai" && models.length === 0)
      throw new Error("Enter at least one model ID for this endpoint.");
    let baseUrl: string | undefined;
    if (input.kind !== "openai") baseUrl = endpointUrl(input.baseUrl || (gemini ? GEMINI_BASE_URL : ""));
    const decisionApi = input.decisionApi;
    if (input.kind === "decision") {
      if (decisionApi !== "systemone" && decisionApi !== "cloudflare")
        throw new Error("Choose a decision endpoint API.");
      if (input.api !== undefined || input.auth === "oauth")
        throw new Error("Use the decision API and an optional API key.");
      if (decisionApi === "cloudflare") {
        if (!/^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/[A-Za-z0-9_-]+\/ai$/.test(baseUrl ?? ""))
          throw new Error("Enter the Workers AI account URL ending in /ai.");
        if (models.some((id) => !CLOUDFLARE_DECISION_MODELS.some((model) => model === id)))
          throw new Error("Choose a Cloudflare Clef decision model.");
      }
    } else if (decisionApi !== undefined) {
      throw new Error("Choose a decision provider to configure a decision endpoint.");
    }
    if (input.kind === "transcription" && (input.api !== undefined || input.auth === "oauth"))
      throw new Error("A transcription provider uses the audio transcriptions API and an optional API key.");
    if (gemini && (input.api !== undefined || input.auth === "oauth"))
      throw new Error("A Gemini provider uses an AI Studio API key.");
    if (input.api !== undefined && input.api !== "chat" && input.api !== "responses")
      throw new Error("Choose Chat Completions or Responses for this endpoint.");
    const api = input.kind === "openai-compatible" && input.api === "responses" ? "responses" : undefined;
    const auth = input.kind === "openai" && input.auth === "oauth" ? "oauth" : "api_key";
    const rows = this.#all();
    const previous = rows.find((row) => row.id === id);
    if (previous && previous.kind !== input.kind)
      throw new Error("A connection cannot change provider type. Remove it and add a new connection instead.");
    const key = input.apiKey?.trim();
    const old = await this.#credentials.read(id);
    if (
      input.kind === "decision" &&
      previous &&
      old?.type === "api_key" &&
      !key &&
      (previous.baseUrl !== baseUrl || previous.decisionApi !== decisionApi)
    )
      throw new Error("Enter an API key again when changing the endpoint for a keyed decision provider.");
    // A stored key is never sent to an endpoint it was not entered for.
    if (
      (input.kind === "openai-compatible" || input.kind === "transcription" || gemini) &&
      previous &&
      old?.type === "api_key" &&
      !key &&
      previous.baseUrl !== baseUrl
    )
      throw new Error("Enter the API key again when changing the base URL of this provider.");
    if (auth === "oauth") {
      if (!old || old.type !== "oauth") throw new Error("Sign in with ChatGPT to create this connection.");
    } else if (key) {
      await this.#credentials.modify(id, async () => ({ type: "api_key", key }) satisfies Credential);
    } else if (old?.type !== "api_key" && (input.kind === "openai" || gemini || decisionApi === "cloudflare")) {
      throw new Error("An API key is required for this connection.");
    }
    // Limits from the last scan are kept while their models are listed; a save that sends new ones replaces them.
    const modelInfo = keepLimits(input.modelInfo ?? previous?.modelInfo ?? {}, models);
    // Audio flags work the same way for any chat provider (OpenAI, Responses, Chat Completions, Gemini).
    const audioCapable = takesAudioInput({ kind: input.kind });
    if (input.audioInput?.length && !audioCapable)
      throw new Error("Only models of a chat provider can take audio input.");
    const availableForAudio = listedModels({ kind: input.kind, models });
    const audioInput = audioCapable
      ? [...new Set(input.audioInput ?? previous?.audioInput ?? [])].filter((model) =>
          availableForAudio.includes(model),
        )
      : [];
    const row: SavedProvider = {
      id,
      name,
      kind: input.kind,
      auth,
      connected: true,
      ...(baseUrl ? { baseUrl } : {}),
      ...(api ? { api } : {}),
      ...(decisionApi ? { decisionApi } : {}),
      ...(audioInput.length > 0 ? { audioInput } : {}),
      models,
      ...(gemini ? { imageModels } : {}),
      ...(Object.keys(modelInfo).length > 0 ? { modelInfo } : {}),
    };
    this.#write([...rows.filter((r) => r.id !== id), row]);
    return row;
  }
  async scanModels(input: ScanProviderModelsRequest): Promise<ScanProviderModelsResponse> {
    const baseUrl = endpointUrl(input.baseUrl);
    const saved = input.id ? this.#all().find((row) => row.id === input.id) : undefined;
    if (saved?.kind === "decision") throw new Error("Enter decision model IDs in the decision provider settings.");
    // Never send a saved key to a changed endpoint or to a redirect destination.
    const key = input.apiKey?.trim() || (saved?.baseUrl === baseUrl ? await this.token(saved.id).catch(() => "") : "");
    if (input.kind === "gemini" || saved?.kind === "gemini") return this.#scanGemini(baseUrl, key);
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/models`, {
        headers: key ? { authorization: `Bearer ${key}` } : {},
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new Error("Could not reach the model endpoint. Check its URL and connection.");
    }
    if (!response.ok) throw new Error(`Model scan failed (HTTP ${response.status}). Check the endpoint and API key.`);
    const reader = response.body?.getReader();
    if (!reader) throw new Error("The endpoint returned an empty model list response.");
    let body = "";
    let bytes = 0;
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 1_048_576) throw new Error("The model list response is too large.");
        body += decoder.decode(value, { stream: true });
      }
    } finally {
      await reader.cancel();
    }
    let data: unknown;
    try {
      data = JSON.parse(body + decoder.decode());
    } catch {
      throw new Error("The endpoint returned an invalid model list.");
    }
    const entries = data && typeof data === "object" && "data" in data ? data.data : undefined;
    if (!Array.isArray(entries)) throw new Error("The endpoint must return an OpenAI-compatible model list.");
    // OpenCode Go lists decision and embedding models beside its chat models; only chat models belong in a connection.
    const chatOnly = baseUrl === OPENCODE_GO_BASE_URL;
    const modelInfo: Record<string, ModelLimits> = {};
    const models = [
      ...new Set(
        entries.flatMap((entry: unknown) => {
          const id = entry && typeof entry === "object" && "id" in entry ? entry.id : undefined;
          if (typeof id !== "string" || !id.trim() || id.length > 100 || /[\r\n\0]/.test(id)) return [];
          const type = (entry as { type?: unknown }).type;
          if (chatOnly && typeof type === "string" && type !== "chat") return [];
          const limits = reportedLimits(entry as Record<string, unknown>);
          if (limits) modelInfo[id.trim()] = limits;
          return [id.trim()];
        }),
      ),
    ];
    if (models.length > 200) throw new Error("The endpoint returned more than 200 models. Enter model IDs manually.");
    return Object.keys(modelInfo).length > 0 ? { models, modelInfo } : { models };
  }
  async #scanGemini(baseUrl: string, key: string): Promise<ScanProviderModelsResponse> {
    if (!key) throw new Error("Enter the Gemini API key to scan its models.");
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/models?pageSize=1000`, {
        headers: { "x-goog-api-key": key },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new Error("Could not reach Gemini. Check the connection.");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(
        response.status === 400 || response.status === 401 || response.status === 403
          ? `Gemini refused the API key (HTTP ${response.status}).`
          : `Model scan failed (HTTP ${response.status}).`,
      );
    }
    const text = await response.text();
    if (text.length > 4 * 1_048_576) throw new Error("The model list response is too large.");

    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error("Gemini returned an invalid model list.");
    }
    const { models, imageModels, otherModels, modelInfo } = splitGeminiModels(data);
    return {
      models,
      imageModels,
      otherModels,
      ...(Object.keys(modelInfo).length > 0 ? { modelInfo } : {}),
    };
  }
  setAudioInput(id: string, model: string, enabled: boolean): Promise<ProviderConnection> {
    return this.#enqueue(async () => {
      const rows = this.#all();
      const row = rows.find((r) => r.id === id);
      if (!row) throw new Error("Provider connection not found.");
      if (!takesAudioInput(row)) throw new Error("Only models of a chat provider can take audio input.");
      const available = listedModels(row);
      if (!available.includes(model)) throw new Error("That model is not listed for this connection.");
      const audioInput = available.filter((m) => (m === model ? enabled : (row.audioInput ?? []).includes(m)));
      const { audioInput: _old, ...rest } = row;
      const next: SavedProvider = { ...rest, ...(audioInput.length > 0 ? { audioInput } : {}) };
      this.#write(rows.map((r) => (r.id === id ? next : r)));
      return next;
    });
  }
  remove(id: string): Promise<void> {
    return this.#enqueue(async () => {
      const rest = this.#all().filter((r) => r.id !== id);
      await this.#credentials.delete(id);
      this.#write(rest);
    });
  }
  decisionEndpoint(id: string): Promise<{ connection: ProviderConnection; key: string } | undefined> {
    return this.#enqueue(async () => {
      const connection = this.#all().find((row) => row.id === id && row.kind === "decision");
      if (!connection?.baseUrl || !connection.decisionApi) return undefined;
      const credential = await this.#credentials.read(id);
      const key = credential?.type === "api_key" ? (credential.key ?? "") : "";
      if (!key && connection.decisionApi === "cloudflare") return undefined;
      return { connection, key };
    });
  }
  async token(id: string): Promise<string> {
    const row = this.#all().find((r) => r.id === id);
    if (!row) throw new Error("Provider connection not found.");
    if (row.kind === "decision") throw new Error("Use the decision endpoint with this provider.");
    const credential = await this.#credentials.read(id);
    if (!credential)
      return row.kind === "openai-compatible" || row.kind === "transcription"
        ? ""
        : (() => {
            throw new Error("Provider is not connected.");
          })();
    if (credential.type === "api_key") return (credential as { key?: string }).key ?? "";
    return (await this.#models.getAuth(id))?.auth.apiKey ?? "";
  }
  async upstreams(): Promise<UpstreamRule[]> {
    return [
      ...this.#all().flatMap((r) => {
        if (!r.baseUrl || r.kind === "decision") return [];
        return [baseUrlRule(r.baseUrl)];
      }),
    ];
  }
  async startOpenAiOAuth(): Promise<{ authorizationUrl: string }> {
    if (this.#oauth) throw new Error("An OpenAI sign-in is already in progress.");
    const state = randomBytes(32).toString("base64url");
    const nonce = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const flow: OpenAiOAuthAttempt = {
      url: "",
      state,
      nonce,
      verifier,
      controller: new AbortController(),
      exchanging: false,
      timer: setTimeout(() => {
        if (this.#oauth === flow) this.cancelOpenAiOAuth();
      }, 10 * 60_000),
    };
    // Reserve before the first await: another start or cancel must observe this attempt.
    this.#oauth = flow;
    this.#oauthError = undefined;
    try {
      const existing = await this.#credentials.read("openai", { signal: flow.controller.signal });
      this.#requireOAuth(flow);
      const existingOAuth =
        existing?.type === "oauth"
          ? (existing as Credential & { clientId?: string; idToken?: string; subject?: string })
          : undefined;
      const clientId = existingOAuth?.clientId;
      if (clientId) flow.clientId = clientId;
      if (existingOAuth?.subject) flow.subject = existingOAuth.subject;
      const authorization = new URL("https://auth.openai.com/api/accounts/authorize");
      const params = new URLSearchParams({
        client_id: clientId ?? "dynamic_agent_client",
        ext_agent_host_id: `urn:uuid:${getDeviceId(dirname(this.#file))}`,
        response_type: "code",
        redirect_uri: "http://127.0.0.1:1455/auth/callback",
        resource: "https://api.openai.com/v1",
        scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
        state,
        nonce,
        code_challenge: challenge,
        code_challenge_method: "S256",
      });
      if (clientId) {
        const idToken = existingOAuth?.idToken;
        if (idToken) params.set("id_token_hint", idToken);
      } else {
        params.set("agent_name_hint", "Rei");
      }
      authorization.search = params.toString();
      flow.url = authorization.toString();
      return { authorizationUrl: flow.url };
    } catch (error) {
      if (this.#oauth === flow) this.cancelOpenAiOAuth();
      throw error;
    }
  }
  async submitOpenAiOAuthCallback(url: string): Promise<void> {
    if (!this.#oauth) throw new Error("No OpenAI sign-in is waiting for a callback.");
    const flow = this.#oauth;
    if (flow.exchanging) throw new Error("This OpenAI sign-in callback is already being processed.");
    flow.exchanging = true;
    try {
      const callback = new URL(url);
      if (callback.origin !== "http://127.0.0.1:1455" || callback.pathname !== "/auth/callback")
        throw new Error("Paste the full OpenAI redirect URL from the browser.");
      if (callback.searchParams.get("state") !== flow.state)
        throw new Error("The OpenAI sign-in state did not match. Start again.");
      const oauthError = callback.searchParams.get("error");
      if (oauthError) throw new Error(`OpenAI sign-in was not approved (${oauthError}).`);
      const code = callback.searchParams.get("code");
      const returnedClientId = callback.searchParams.get("client_id");
      const clientId = flow.clientId ?? returnedClientId;
      if (
        !code ||
        !clientId ||
        clientId === "dynamic_agent_client" ||
        (flow.clientId !== undefined && returnedClientId !== null && returnedClientId !== flow.clientId)
      )
        throw new Error("The OpenAI redirect did not include a valid authorization code and issued client ID.");
      const response = await fetch("https://auth.openai.com/api/accounts/oauth/token", {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: clientId,
          code,
          code_verifier: flow.verifier,
          redirect_uri: "http://127.0.0.1:1455/auth/callback",
          resource: "https://api.openai.com/v1",
        }),
        signal: AbortSignal.any([flow.controller.signal, AbortSignal.timeout(30_000)]),
      });
      this.#requireOAuth(flow);
      const token = (await response.json()) as Record<string, unknown>;
      if (!response.ok) throw new Error("OpenAI could not complete sign-in. Start a fresh sign-in and try again.");
      const access = typeof token.access_token === "string" ? token.access_token : "";
      const refresh = typeof token.refresh_token === "string" ? token.refresh_token : "";
      const idToken = typeof token.id_token === "string" ? token.id_token : "";
      const scopes = typeof token.scope === "string" ? token.scope.split(/\s+/).filter(Boolean) : [];
      if (
        !access ||
        !refresh ||
        !idToken ||
        !scopes.includes("chatgpt.tokens.use.direct") ||
        typeof token.expires_in !== "number" ||
        !Number.isFinite(token.expires_in) ||
        token.expires_in <= 0
      )
        throw new Error(
          "OpenAI did not grant the required ChatGPT model access. Review the requested permissions and reconnect.",
        );
      const subject = await verifyOpenAiIdToken(idToken, clientId, flow.nonce, flow.controller.signal);
      this.#requireOAuth(flow);
      if (flow.subject && subject !== flow.subject)
        throw new Error("OpenAI returned a different ChatGPT account. Disconnect it before switching accounts.");
      const credential: Credential = {
        type: "oauth",
        access,
        refresh,
        expires: Date.now() + token.expires_in * 1000 - 180_000,
        clientId,
        scopes,
        idToken,
        subject,
      };
      await this.#enqueue(async () => {
        this.#requireOAuth(flow);
        const rows = this.#all();
        await this.#credentials.modify(
          "openai",
          async () => {
            this.#requireOAuth(flow);
            return credential;
          },
          { signal: flow.controller.signal },
        );
        // Signing in again keeps what was chosen for the connection: its models, their limits and the audio models.
        const previous = rows.find((r) => r.id === "openai");
        this.#write([
          ...rows.filter((r) => r.id !== "openai"),
          { id: "openai", name: "OpenAI", kind: "openai", models: [], ...previous, auth: "oauth", connected: true },
        ]);
      });
      if (this.#oauth === flow) {
        clearTimeout(flow.timer);
        this.#oauth = undefined;
      }
    } catch (error) {
      if (this.#oauth === flow) this.#oauthError = error instanceof Error ? error.message : "OpenAI sign-in failed.";
      throw error;
    } finally {
      flow.exchanging = false;
    }
  }
  #requireOAuth(flow: OpenAiOAuthAttempt): void {
    if (this.#oauth !== flow) throw new Error("This OpenAI sign-in is no longer active. Start again.");
    flow.controller.signal.throwIfAborted();
  }
  openAiOAuthStatus(): { pending: boolean; authorizationUrl?: string; error?: string } {
    return this.#oauth
      ? { pending: true, ...(this.#oauth.url ? { authorizationUrl: this.#oauth.url } : {}) }
      : { pending: false, ...(this.#oauthError ? { error: this.#oauthError } : {}) };
  }
  cancelOpenAiOAuth(): void {
    if (this.#oauth) {
      const flow = this.#oauth;
      this.#oauth = undefined;
      clearTimeout(flow.timer);
      flow.controller.abort();
    }
    this.#oauthError = undefined;
  }
}

let jwksCache: { keys: JsonWebKey[]; expiresAt: number } | undefined;
async function verifyOpenAiIdToken(
  token: string,
  audience: string,
  nonce: string,
  signal: AbortSignal,
): Promise<string> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("OpenAI returned an invalid ID token.");
  const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8")) as { kid?: string; alg?: string };
  const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as {
    iss?: string;
    aud?: string | string[];
    exp?: number;
    iat?: number;
    nonce?: string;
    sub?: string;
  };
  const now = Date.now() / 1000;
  if (
    payload.iss !== "https://auth.openai.com" ||
    !(payload.aud === audience || (Array.isArray(payload.aud) && payload.aud.includes(audience))) ||
    !payload.exp ||
    payload.exp < now - 5 ||
    typeof payload.iat !== "number" ||
    payload.iat > now + 5 ||
    payload.nonce !== nonce ||
    !payload.sub
  )
    throw new Error("OpenAI returned identity claims that do not match this sign-in.");
  if (!jwksCache || jwksCache.expiresAt < Date.now()) {
    const response = await fetch("https://auth.openai.com/.well-known/jwks.json", {
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if (!response.ok) throw new Error("OpenAI signing keys could not be checked.");
    const data = (await response.json()) as { keys?: JsonWebKey[] };
    jwksCache = { keys: data.keys ?? [], expiresAt: Date.now() + 3_600_000 };
  }
  const jwk = jwksCache.keys.find((key) => (key as JsonWebKey & { kid?: string }).kid === header.kid);
  if (!jwk || !header.alg || !["RS256", "ES256"].includes(header.alg))
    throw new Error("OpenAI ID token uses an unknown signing key.");
  const key = createPublicKey({ key: jwk as any, format: "jwk" });
  const data = Buffer.from(`${parts[0]}.${parts[1]}`);
  const signature = Buffer.from(parts[2]!, "base64url");
  const valid =
    header.alg === "RS256"
      ? verifySignature("RSA-SHA256", data, key, signature)
      : verifySignature("sha256", data, { key, dsaEncoding: "ieee-p1363" }, signature);
  if (!valid) throw new Error("OpenAI ID token signature is invalid.");
  return payload.sub;
}
