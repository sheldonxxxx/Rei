import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Credential } from "@earendil-works/pi-ai";
import { nullLogger } from "@rei/logging";
import { PROVIDER_HEADER, SYSTEM_ONE_PATH, UPSTREAM_HEADER } from "@rei/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGatewayApp, createGatewayApps } from "../src/core/proxy.ts";
import { createRedactor } from "../src/core/redact.ts";
import { DEFAULT_UPSTREAMS } from "../src/core/upstream.ts";
import { FileCredentialStore } from "../src/node/credstore.ts";
import { FileProviderManager } from "../src/node/providers.ts";
import { FileSecretStore } from "../src/node/secretstore.ts";
import { noopCallLog } from "./noop-calls.ts";

let dir: string;
let credentials: FileCredentialStore;
let providers: FileProviderManager;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rei-providers-"));
  credentials = new FileCredentialStore(join(dir, "secret", "credentials.json"));
  providers = new FileProviderManager(join(dir, "secret", "providers.json"), credentials);
});
afterEach(() => {
  vi.restoreAllMocks();
  providers.cancelOpenAiOAuth();
  rmSync(dir, { recursive: true, force: true });
});

function providerApp() {
  return createGatewayApp({
    standin: "test-standin",
    providers,
    tokens: { accessToken: async () => "", status: async () => ({ signedIn: false, accessExpiresInS: null }) },
    calls: noopCallLog(),
    models: () => [],
    version: "test",
    upstreams: [],
    redactor: createRedactor(),
    log: nullLogger,
  });
}

describe("provider route authentication", () => {
  it.each([
    ["GET", "/providers"],
    ["POST", "/providers"],
    ["POST", "/providers/scan"],
    ["DELETE", "/providers/custom"],
    ["POST", "/providers/openai/oauth/start"],
    ["GET", "/providers/openai/oauth/status"],
    ["POST", "/providers/openai/oauth/callback"],
    ["DELETE", "/providers/openai/oauth"],
  ])("requires the server token for %s %s", async (method, path) => {
    const app = providerApp();
    for (const token of ["", "wrong-standin"]) {
      const response = await app.request(path, { method, headers: token ? { authorization: `Bearer ${token}` } : {} });
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ error: { code: "bad_token" } });
    }
  });

  it("accepts an authenticated request to a provider subroute", async () => {
    const response = await providerApp().request("/providers/openai/oauth/status", {
      headers: { authorization: "Bearer test-standin" },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ pending: false });
  });
});

it("sends nothing to the provider when the caller left while its credential was fetched", async () => {
  const caller = new AbortController();
  const upstream = vi.fn(async () => Response.json({}));
  const app = createGatewayApp({
    standin: "test-standin",
    tokens: {
      accessToken: async () => {
        caller.abort();
        return "token";
      },
      status: async () => ({ signedIn: true, accessExpiresInS: null }),
    },
    fetch: upstream as unknown as typeof fetch,
    calls: noopCallLog(),
    models: () => [],
    version: "test",
    upstreams: DEFAULT_UPSTREAMS,
    redactor: createRedactor(),
    log: nullLogger,
  });
  const response = await app.request("/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer test-standin", [UPSTREAM_HEADER]: "https://api.openai.com/v1/responses" },
    body: JSON.stringify({ model: "m", input: "hi" }),
    signal: caller.signal,
  });
  expect(response.status).toBe(499);
  expect(upstream).not.toHaveBeenCalled();
});

describe("a provider list that cannot be read", () => {
  it("stops a save or a removal instead of dropping the other connections", async () => {
    const custom = { kind: "openai-compatible" as const, baseUrl: "https://models.test/v1", models: ["m"] };
    await providers.save({ ...custom, id: "one", name: "One", apiKey: "k" });
    const file = join(dir, "secret", "providers.json");
    const saved = readFileSync(file, "utf8");
    for (const damaged of ["", "{}"]) {
      writeFileSync(file, damaged);
      await expect(providers.save({ ...custom, id: "two", name: "Two" })).rejects.toThrow("cannot be read");
      await expect(providers.remove("one")).rejects.toThrow("cannot be read");
      expect(readFileSync(file, "utf8")).toBe(damaged);
    }
    writeFileSync(file, saved);
    expect(await providers.list()).toMatchObject([{ id: "one", connected: true }]);
  });
});

describe("decision providers", () => {
  const model = "@cf/cloudflare/clef-flash";
  const request = {
    model,
    state: "The sky is blue.",
    questions: { blue: { type: "noul", instructions: "Is the sky blue?" } },
  };
  const result = { answers: { blue: { type: "noul", noul: 0.99 } }, usage: { input_tokens: 29 } };
  const native = {
    id: "decision-cloudflare",
    kind: "decision" as const,
    name: "Cloudflare decisions",
    decisionApi: "cloudflare" as const,
    baseUrl: "https://api.cloudflare.com/client/v4/accounts/example/ai",
    apiKey: "test-decision-key",
    models: [model],
  };

  function decisionApps(fetch: typeof globalThis.fetch) {
    return createGatewayApps({
      standin: "test-standin",
      providers,
      tokens: { accessToken: async () => "", status: async () => ({ signedIn: false, accessExpiresInS: null }) },
      calls: noopCallLog(),
      models: () => [],
      version: "test",
      upstreams: [],
      redactor: createRedactor(),
      log: nullLogger,
      secrets: new FileSecretStore(join(dir, "secret", "gateway-state.json")),
      fetch,
    });
  }

  function options(id: string, body: unknown = request, token = "test-standin", extra: Record<string, string> = {}) {
    return {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        [PROVIDER_HEADER]: id,
        ...extra,
      },
      body: JSON.stringify(body),
    };
  }

  it("routes a scoped shared caller to native Cloudflare and returns a System One answer", async () => {
    await providers.save(native);
    const upstream = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({ success: true, result }),
    );
    const { internal, shared } = decisionApps(upstream);
    const issue = async (id: string, scopes: string[]) => {
      const response = await internal.request("/callers", {
        ...options("", { id, scopes }),
      });
      expect(response.ok).toBe(true);
      return (await response.json()).token;
    };
    const modelToken = await issue("model-app", ["models"]);
    expect((await shared.request(SYSTEM_ONE_PATH, options(native.id, request, modelToken))).status).toBe(403);
    const decisionToken = await issue("decision-app", ["decisions"]);
    expect((await shared.request("/v1/chat/completions", options(native.id, request, decisionToken))).status).toBe(403);
    expect(
      (await shared.request(SYSTEM_ONE_PATH, options(native.id, { ...request, model: "unknown" }, decisionToken)))
        .status,
    ).toBe(400);
    expect(
      (
        await shared.request(
          SYSTEM_ONE_PATH,
          options(native.id, request, decisionToken, { [UPSTREAM_HEADER]: "https://other.example" }),
        )
      ).status,
    ).toBe(400);
    expect(upstream).not.toHaveBeenCalled();

    const response = await shared.request(SYSTEM_ONE_PATH, options(native.id, request, decisionToken));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(result);
    const [url, init] = upstream.mock.calls[0]!;
    expect(String(url)).toBe(`${native.baseUrl}/run/${model}`);
    expect(JSON.parse(String(init?.body))).toEqual({ ...request, model: "clef-flash" });
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-decision-key");
    expect(init?.redirect).toBe("manual");
  });

  it("forwards System One requests to their configured endpoint and keeps decision keys out of chat and discovery", async () => {
    const saved = await providers.save({
      id: "compatible-decision",
      kind: "decision",
      name: "System One",
      decisionApi: "systemone",
      baseUrl: "http://decision.example/v1",
      models: ["judge"],
    });
    const upstream = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json(result));
    const { internal } = decisionApps(upstream);
    expect((await internal.request("/v1/chat/completions", options(saved.id))).status).toBe(400);
    await expect(providers.scanModels({ id: saved.id, baseUrl: saved.baseUrl! })).rejects.toThrow("decision");
    expect(await providers.upstreams()).toEqual([]);
    const body = { ...request, model: "judge" };
    const response = await internal.request(SYSTEM_ONE_PATH, options(saved.id, body));
    expect(await response.json()).toEqual(result);
    const [url, init] = upstream.mock.calls[0]!;
    expect(String(url)).toBe("http://decision.example/v1/systemone");
    expect(JSON.parse(String(init?.body))).toEqual(body);
    expect(new Headers(init?.headers).has("authorization")).toBe(false);
  });

  it("rejects unexpected native endpoints and refuses to reuse a saved decision key at a changed URL", async () => {
    await expect(providers.save({ ...native, baseUrl: `${native.baseUrl}/v1` })).rejects.toThrow("ending in /ai");
    await expect(providers.save({ ...native, models: ["ordinary-chat-model"] })).rejects.toThrow("Clef");
    await providers.save(native);
    const { apiKey: _secret, ...input } = native;
    await expect(providers.save({ ...input, baseUrl: native.baseUrl.replace("example", "different") })).rejects.toThrow(
      "again",
    );
    expect(JSON.stringify(await providers.list())).not.toContain(native.apiKey);
  });

  it("refuses to reuse a saved openai-compatible API key when its base URL changes", async () => {
    const saved = await providers.save({
      id: "compat-keyed",
      kind: "openai-compatible",
      name: "Compat",
      baseUrl: "https://one.example/v1",
      apiKey: "sk-compat-secret",
      models: ["m1"],
    });
    // Same base URL without apiKey keeps the stored key.
    await providers.save({
      id: saved.id,
      kind: "openai-compatible",
      name: "Compat Renamed",
      baseUrl: "https://one.example/v1",
      models: ["m1"],
    });
    // Changed base URL without apiKey is refused.
    await expect(
      providers.save({
        id: saved.id,
        kind: "openai-compatible",
        name: "Compat Renamed",
        baseUrl: "https://two.example/v1",
        models: ["m1"],
      }),
    ).rejects.toThrow("again");
    // Changed base URL with a new apiKey succeeds.
    await providers.save({
      id: saved.id,
      kind: "openai-compatible",
      name: "Compat Moved",
      baseUrl: "https://two.example/v1",
      apiKey: "sk-new-secret",
      models: ["m1"],
    });
    // Keyless openai-compatible endpoints can still change base URL freely.
    const keyless = await providers.save({
      id: "compat-keyless",
      kind: "openai-compatible",
      name: "Local",
      baseUrl: "https://local-1.example/v1",
      models: ["m1"],
    });
    await providers.save({
      id: keyless.id,
      kind: "openai-compatible",
      name: "Local",
      baseUrl: "https://local-2.example/v1",
      models: ["m1"],
    });
  });

  it("keeps native Workers AI inference behind the decision adapter and allows Cloudflare chat", async () => {
    await providers.save({
      id: "old-workers-ai",
      kind: "openai-compatible",
      name: "Old Workers AI",
      baseUrl: native.baseUrl,
      apiKey: native.apiKey,
      models: [model],
    });
    const chatModel = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
    await providers.save({
      id: "workers-chat",
      kind: "openai-compatible",
      name: "Cloudflare chat",
      baseUrl: `${native.baseUrl}/v1`,
      apiKey: "chat-fixture-key",
      models: [chatModel],
    });
    const upstream = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ choices: [] }));
    const { internal } = decisionApps(upstream);
    const route = `/v1/run/${model}`;
    const old = await internal.request(route, options("old-workers-ai"));
    const overridden = await internal.request(
      "/v1/chat/completions",
      options("old-workers-ai", request, "test-standin", {
        [UPSTREAM_HEADER]: `${native.baseUrl}/%72un/${model}`,
      }),
    );
    expect(old.status).toBe(403);
    expect(overridden.status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();

    const chat = await internal.request("/v1/chat/completions", options("workers-chat", { model: chatModel }));
    expect(chat.status).toBe(200);
    expect(String(upstream.mock.calls[0]?.[0])).toBe(`${native.baseUrl}/v1/chat/completions`);
  });

  it("returns errors for a native failure envelope, missing answers and redirects", async () => {
    await providers.save(native);
    const upstream = vi.fn<typeof fetch>();
    const { internal } = decisionApps(upstream);
    upstream.mockResolvedValueOnce(
      Response.json({ success: false, errors: [{ message: "private upstream message" }] }),
    );
    upstream.mockResolvedValueOnce(Response.json({ success: true, result: { answers: {} } }));
    upstream.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "https://elsewhere.example" } }),
    );
    for (let i = 0; i < 3; i++) {
      const response = await internal.request(SYSTEM_ONE_PATH, options(native.id));
      expect(response.status).toBe(502);
      expect(await response.text()).not.toContain("private upstream message");
      expect(response.headers.has("location")).toBe(false);
    }
    expect(upstream).toHaveBeenCalledTimes(3);
  });
});

describe("gateway provider settings", () => {
  it("reports only connected providers in public status, without private connection data", async () => {
    await providers.save({
      id: "local",
      kind: "openai-compatible",
      name: "Local model",
      baseUrl: "https://private-provider.example/v1",
      apiKey: "test-private-local-key",
      models: ["private-model"],
    });
    await providers.save({ kind: "openai", name: "Disconnected OpenAI", apiKey: "test-disconnected-key" });
    await credentials.delete("openai");
    await providers.save({
      id: "other",
      kind: "openai-compatible",
      name: "Other",
      baseUrl: "https://other-provider.example/v1",
      apiKey: "test-private-other-key",
      models: ["other-model"],
    });

    const response = await providerApp().request("/status");
    expect(response.status).toBe(200);
    const status = await response.json();
    expect(status.providers).toEqual([
      { id: "local", name: "Local model", kind: "openai-compatible" },
      { id: "other", name: "Other", kind: "openai-compatible" },
    ]);
    for (const privateValue of [
      "test-private-local-key",
      "test-private-other-key",
      "test-disconnected-key",
      "https://private-provider.example/v1",
      "private-model",
    ])
      expect(JSON.stringify(status)).not.toContain(privateValue);
  });

  it.each(["http://host.docker.internal:18000/v1", "http://192.0.2.5:18000/v1", "http://llm.example/v1"])(
    "saves and scans %s and reuses keys only for the saved URL",
    async (baseUrl) => {
      const saved = await providers.save({
        kind: "openai-compatible",
        name: "oMLX",
        baseUrl,
        apiKey: "local-test-key",
        models: ["small-model"],
      });
      expect(saved.baseUrl).toBe(baseUrl);
      expect(await providers.token(saved.id)).toBe("local-test-key");
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(Response.json({ data: [{ id: "small-model" }, { id: "small-model" }, { id: 23 }] }));
      expect(await providers.scanModels({ id: saved.id, baseUrl: saved.baseUrl! })).toEqual({
        models: ["small-model"],
      });
      expect(fetch).toHaveBeenLastCalledWith(
        `${saved.baseUrl}/models`,
        expect.objectContaining({ headers: { authorization: "Bearer local-test-key" }, redirect: "error" }),
      );
      fetch.mockResolvedValueOnce(Response.json({ data: [] }));
      await providers.scanModels({ id: saved.id, baseUrl: "https://another.example/v1" });
      expect(fetch).toHaveBeenLastCalledWith(
        "https://another.example/v1/models",
        expect.objectContaining({ headers: {} }),
      );
    },
  );

  it("reads each model's context and output limits from the endpoint and keeps only the saved, valid ones", async () => {
    const saved = await providers.save({
      kind: "openai-compatible",
      name: "limits",
      baseUrl: "https://limits.example/v1",
      apiKey: "local-test-key",
      models: ["sized", "unsized"],
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        data: [
          { id: "sized", context_length: 32768, max_completion_tokens: 4096 },
          { id: "unsized", owned_by: "x" },
          { id: "unlisted", context_length: 1024 },
          { id: "bad", context_length: -5 },
        ],
      }),
    );
    expect(await providers.scanModels({ id: saved.id, baseUrl: saved.baseUrl! })).toEqual({
      models: ["sized", "unsized", "unlisted", "bad"],
      modelInfo: { sized: { contextWindow: 32768, maxTokens: 4096 }, unlisted: { contextWindow: 1024 } },
    });
    // Limits are saved only for models in the connection's list; invalid numbers never reach the store.
    const stored = await providers.save({
      id: saved.id,
      kind: "openai-compatible",
      name: "limits",
      baseUrl: "https://limits.example/v1",
      models: ["sized"],
      modelInfo: { sized: { contextWindow: 8192, maxTokens: 0 }, other: { contextWindow: 9 } },
    });
    expect(stored.modelInfo).toEqual({ sized: { contextWindow: 8192 } });
  });

  it("reads OpenCode Go's nested limits and keeps only its chat models", async () => {
    const baseUrl = "https://opencode.ai/inference/go/openai/v1";
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        object: "list",
        data: [
          { id: "chat-model", type: "chat", limit: { context: 200000, output: 32000 } },
          { id: "aux-model", type: "decision", limit: { context: 400000, output: 128000 } },
          { id: "embed-model", type: "embedding", limit: { context: 8192, output: 8192 } },
          { id: "no-limits", type: "chat" },
        ],
      }),
    );
    expect(await providers.scanModels({ baseUrl })).toEqual({
      models: ["chat-model", "no-limits"],
      modelInfo: { "chat-model": { contextWindow: 200000, maxTokens: 32000 } },
    });
  });

  it("hides upstream authentication error bodies", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("secret-detail", { status: 401 }));
    await expect(providers.scanModels({ baseUrl: "https://example.com/v1" })).rejects.toThrow("HTTP 401");
    fetch.mockResolvedValueOnce(Response.json({ wrong: [] }));
    await expect(providers.scanModels({ baseUrl: "https://example.com/v1" })).rejects.toThrow(
      "OpenAI-compatible model list",
    );
  });

  it("keeps every connection when saves arrive concurrently", async () => {
    const inputs = ["first", "second", "third"].map((id) => ({
      id,
      kind: "openai-compatible" as const,
      name: id,
      baseUrl: "https://llm.example/v1",
      models: ["model-a"],
      apiKey: `test-key-${id}`,
    }));
    await Promise.all(inputs.map((input) => providers.save(input)));
    expect((await providers.list()).map((row) => row.id).sort()).toEqual(["first", "second", "third"]);
    for (const input of inputs) expect(await providers.token(input.id)).toBe(input.apiKey);
  });

  it("keeps accepting mutations after an earlier save fails", async () => {
    const rejected = providers.save({ kind: "openai", name: "Missing key" });
    const accepted = providers.save({ kind: "openai", name: "Valid", apiKey: "test-key" });
    await expect(rejected).rejects.toThrow("API key is required");
    await expect(accepted).resolves.toMatchObject({ id: "openai" });
    await providers.remove("openai");
    expect(await providers.list()).toEqual([]);
  });

  it("stores API keys privately and returns only redacted connection metadata", async () => {
    const openai = await providers.save({ kind: "openai", name: "OpenAI", apiKey: "sk-private-openai" });
    const custom = await providers.save({
      kind: "openai-compatible",
      name: "Local model service",
      baseUrl: "https://llm.example/v1/",
      models: ["model-a"],
      apiKey: "sk-private-custom",
    });

    expect(await providers.list()).toEqual([openai, custom]);
    expect(JSON.stringify(await providers.list())).not.toContain("sk-private");
    expect(await providers.token("openai")).toBe("sk-private-openai");
    expect(await providers.token(custom.id)).toBe("sk-private-custom");
    expect(await providers.upstreams()).toContainEqual({
      protocol: "https:",
      host: "llm.example",
      port: "",
      pathPrefix: "/v1/",
    });
    expect(statSync(credentials.file).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "secret", "providers.json")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dir, "secret", "providers.json"), "utf8")).not.toContain("sk-private");
  });

  it("accepts keyless HTTPS endpoints and checks endpoint and ID validation", async () => {
    const row = await providers.save({
      kind: "openai-compatible",
      name: "No key",
      baseUrl: "https://llm.example/v1",
      models: ["model-a"],
    });
    expect(row.connected).toBe(true);
    expect(await providers.token(row.id)).toBe("");
    await expect(
      providers.save({ kind: "openai-compatible", name: "Bad", baseUrl: "https://llm.example/v1", models: [] }),
    ).rejects.toThrow("at least one model ID");
    await expect(
      providers.save({
        kind: "openai-compatible",
        id: "openai",
        name: "Collision",
        baseUrl: "https://llm.example/v1",
        models: ["model-a"],
      }),
    ).rejects.toThrow("reserved");
  });

  it.each([
    "ftp://llm.example/v1",
    "http://user:password@llm.example/v1",
    "http://llm.example/v1?key=value",
    "http://llm.example/v1#fragment",
    "http://llm.example/v1?",
    "http://llm.example/v1#",
    "https://user:password@example.com/v1",
    "https://example.com/v1?api_key=secret",
  ])("rejects invalid provider endpoint %s", async (baseUrl) => {
    const fetch = vi.spyOn(globalThis, "fetch");
    const message = "Use an HTTP or HTTPS URL without credentials, query parameters or fragments.";
    await expect(
      providers.save({ kind: "openai-compatible", name: "Bad", baseUrl, models: ["model-a"] }),
    ).rejects.toThrow(message);
    await expect(providers.scanModels({ baseUrl })).rejects.toThrow(message);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("stores the Responses API choice only for custom endpoints and defaults to Chat Completions", async () => {
    const responses = await providers.save({
      kind: "openai-compatible",
      id: "resp-1",
      name: "Responses",
      baseUrl: "https://llm.example/v1",
      api: "responses",
      models: ["model-a"],
    });
    expect(responses.api).toBe("responses");
    const chat = await providers.save({
      kind: "openai-compatible",
      id: "chat-1",
      name: "Chat",
      baseUrl: "https://llm.example/v1",
      models: ["model-a"],
    });
    expect(chat.api).toBeUndefined();
    // Switching an existing endpoint back to Chat Completions clears the stored choice.
    const switched = await providers.save({
      kind: "openai-compatible",
      id: "resp-1",
      name: "Responses",
      baseUrl: "https://llm.example/v1",
      api: "chat",
      models: ["model-a"],
    });
    expect(switched.api).toBeUndefined();
    expect((await providers.list()).find((row) => row.id === "resp-1")?.api).toBeUndefined();
    await expect(
      providers.save({
        kind: "openai-compatible",
        name: "Bad",
        baseUrl: "https://llm.example/v1",
        models: ["model-a"],
        api: "anthropic" as never,
      }),
    ).rejects.toThrow("Chat Completions or Responses");
  });

  it("requires a new API key before changing an OpenAI OAuth connection to API-key auth", async () => {
    await credentials.modify(
      "openai",
      async () =>
        ({
          type: "oauth",
          access: "previous-access",
          refresh: "previous-refresh",
          expires: Date.now() + 3_600_000,
          clientId: "issued-client",
          scopes: ["openid", "chatgpt.tokens.use.direct"],
        }) as Credential,
    );
    await expect(providers.save({ kind: "openai", name: "OpenAI", auth: "api_key" })).rejects.toThrow(
      "API key is required",
    );
    expect(await credentials.read("openai")).toMatchObject({ type: "oauth", access: "previous-access" });
  });

  it("completes OpenAI OAuth with PKCE, callback state and verified ID token", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const kid = "test-key";
    const jwk = { ...publicKey.export({ format: "jwk" }), kid };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === "/api/accounts/oauth/token") {
        const form = new URLSearchParams(String(init?.body ?? ""));
        expect(form.get("grant_type")).toBe("authorization_code");
        expect(form.get("client_id")).toBe("issued-client");
        expect(form.get("code")).toBe("code");
        expect(
          createHash("sha256")
            .update(form.get("code_verifier") ?? "")
            .digest("base64url"),
        ).toBe(authorization.searchParams.get("code_challenge"));
        return Response.json({
          access_token: "access-secret",
          refresh_token: "refresh-secret",
          id_token: idToken(),
          scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
          expires_in: 3600,
        });
      }
      if (url.pathname === "/.well-known/jwks.json") return Response.json({ keys: [jwk] });
      throw new Error(`Unexpected test request: ${url.pathname}`);
    }) as typeof fetch;
    await providers.save({
      kind: "openai",
      name: "Work",
      apiKey: "sk-test",
      models: ["gpt-listen"],
      audioInput: ["gpt-listen"],
    });
    const start = await providers.startOpenAiOAuth();
    const authorization = new URL(start.authorizationUrl);
    const state = authorization.searchParams.get("state")!;
    const nonce = authorization.searchParams.get("nonce")!;
    function idToken() {
      const header = Buffer.from(JSON.stringify({ alg: "RS256", kid })).toString("base64url");
      const payload = Buffer.from(
        JSON.stringify({
          iss: "https://auth.openai.com",
          aud: "issued-client",
          exp: Date.now() / 1000 + 3600,
          iat: Date.now() / 1000,
          nonce,
          sub: "user-1",
        }),
      ).toString("base64url");
      const unsigned = `${header}.${payload}`;
      return `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned), privateKey).toString("base64url")}`;
    }
    try {
      await expect(
        providers.submitOpenAiOAuthCallback(
          `http://127.0.0.1:1455/auth/callback?code=code&client_id=issued-client&state=wrong`,
        ),
      ).rejects.toThrow("state did not match");
      await providers.submitOpenAiOAuthCallback(
        `http://127.0.0.1:1455/auth/callback?code=code&client_id=issued-client&state=${state}`,
      );
      expect(providers.openAiOAuthStatus()).toMatchObject({ pending: false });
      // The sign-in replaces the key and keeps the rest of the connection.
      expect(await providers.list()).toEqual([
        {
          id: "openai",
          kind: "openai",
          name: "Work",
          auth: "oauth",
          connected: true,
          models: ["gpt-listen"],
          audioInput: ["gpt-listen"],
        },
      ]);
      expect(await credentials.read("openai")).toMatchObject({
        type: "oauth",
        access: "access-secret",
        refresh: "refresh-secret",
        clientId: "issued-client",
      });
    } finally {
      globalThis.fetch = originalFetch;
      providers.cancelOpenAiOAuth();
    }
  });

  it("reuses a ChatGPT registration for reauthorization when the callback omits client_id", async () => {
    await credentials.modify(
      "openai",
      async () =>
        ({
          type: "oauth",
          access: "previous-access",
          refresh: "previous-refresh",
          expires: Date.now() + 3_600_000,
          clientId: "issued-client",
          idToken: "previous-id-token",
          subject: "user-1",
          scopes: ["openid", "chatgpt.tokens.use.direct"],
        }) as Credential,
    );
    const originalFetch = globalThis.fetch;
    let exchangeClientId: string | null = null;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname !== "/api/accounts/oauth/token") throw new Error(`Unexpected test request: ${url.pathname}`);
      exchangeClientId = new URLSearchParams(String(init?.body ?? "")).get("client_id");
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }) as typeof fetch;
    try {
      const start = await providers.startOpenAiOAuth();
      const authorization = new URL(start.authorizationUrl);
      expect(authorization.searchParams.get("client_id")).toBe("issued-client");
      expect(authorization.searchParams.get("id_token_hint")).toBe("previous-id-token");
      expect(authorization.searchParams.has("agent_name_hint")).toBe(false);
      const state = authorization.searchParams.get("state")!;
      await expect(
        providers.submitOpenAiOAuthCallback(`http://127.0.0.1:1455/auth/callback?code=code&state=${state}`),
      ).rejects.toThrow("could not complete sign-in");
      expect(exchangeClientId).toBe("issued-client");
      expect(await credentials.read("openai")).toMatchObject({ access: "previous-access", clientId: "issued-client" });
    } finally {
      globalThis.fetch = originalFetch;
      providers.cancelOpenAiOAuth();
    }
  });
});
