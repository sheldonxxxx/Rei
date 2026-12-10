// Transcription providers (docs/adr/0028): saved like custom endpoints, routed by x-rei-provider-id, restricted to the
// speech-to-text paths, given long time limits, and listed for callers at GET /transcription/models.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nullLogger } from "@rei/logging";
import {
  type GatewayCallRecord,
  PROVIDER_HEADER,
  type SaveProviderConnectionRequest,
  type TranscriptionModelsResponse,
  UPSTREAM_HEADER,
} from "@rei/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scopeFor } from "../src/core/callers.ts";
import { multipartBoundary, multipartField } from "../src/core/multipart.ts";
import { createGatewayApps } from "../src/core/proxy.ts";
import { createRedactor } from "../src/core/redact.ts";
import type { GatewayDeps } from "../src/core/types.ts";
import { loadConfig } from "../src/node/config.ts";
import { FileCredentialStore } from "../src/node/credstore.ts";
import { FileProviderManager } from "../src/node/providers.ts";
import { FileSecretStore } from "../src/node/secretstore.ts";
import { noopCallLog } from "./noop-calls.ts";

let dir: string;
let providers: FileProviderManager;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rei-transcription-"));
  providers = new FileProviderManager(
    join(dir, "secret", "providers.json"),
    new FileCredentialStore(join(dir, "secret", "credentials.json")),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const STANDIN = "test-standin-token";
const whisper: SaveProviderConnectionRequest = {
  id: "stt",
  kind: "transcription",
  name: "Speech API",
  transcriptionApi: "transcriptions",
  baseUrl: "https://stt.example/v1",
  apiKey: "test-stt-key",
  models: ["whisper-1", "gpt-4o-transcribe"],
};
const gemini: SaveProviderConnectionRequest = {
  id: "gemini-stt",
  kind: "transcription",
  name: "Gemini",
  transcriptionApi: "chat",
  baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
  apiKey: "test-gemini-key",
  models: ["gemini-flash-latest"],
};
const chat: SaveProviderConnectionRequest = {
  id: "chat",
  kind: "openai-compatible",
  name: "Chat",
  baseUrl: "https://chat.example/v1",
  models: ["chat-model"],
};

function apps(fetch: typeof globalThis.fetch, extra: Partial<GatewayDeps> = {}) {
  const records: GatewayCallRecord[] = [];
  const built = createGatewayApps({
    standin: STANDIN,
    providers,
    tokens: { accessToken: async () => "", status: async () => ({ signedIn: false, accessExpiresInS: null }) },
    calls: noopCallLog({ insert: (record) => void records.push(record) }),
    models: () => [],
    version: "test",
    upstreams: [],
    redactor: createRedactor(),
    log: nullLogger,
    secrets: new FileSecretStore(join(dir, "secret", "gateway-state.json")),
    fetch,
    ...extra,
  });
  return { ...built, records };
}

const auth = (token = STANDIN, provider?: string) => ({
  authorization: `Bearer ${token}`,
  ...(provider ? { [PROVIDER_HEADER]: provider } : {}),
});

async function issue(internal: ReturnType<typeof apps>["internal"], body: unknown): Promise<string> {
  const response = await internal.request("/callers", {
    method: "POST",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { token: string }).token;
}

/** An upstream that answers after `ms`, or fails like fetch when the gateway aborts it first. */
function slowUpstream(ms: number, body: unknown = { text: "hello" }) {
  return vi.fn(
    (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(Response.json(body)), ms);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new DOMException("The operation was aborted.", "AbortError"));
        });
      }),
  );
}

/**
 * Fake timers only move once the request reached the upstream: the gateway reads its files with real I/O first.
 * (vi.waitFor itself nudges fake timers forward a few milliseconds while it polls.)
 */
const reached = (upstream: ReturnType<typeof vi.fn>, calls: number) =>
  vi.waitFor(() => expect(upstream).toHaveBeenCalledTimes(calls));

function audioForm(model: string, modelFirst = false): FormData {
  const form = new FormData();
  const file = new File([new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 1, 2, 3])], "clip.wav", { type: "audio/wav" });
  if (modelFirst) form.append("model", model);
  form.append("file", file);
  if (!modelFirst) form.append("model", model);
  form.append("response_format", "json");
  return form;
}

describe("saving transcription providers", () => {
  it("stores the API choice and a write-only key, and lists the connection as connected", async () => {
    const saved = await providers.save(whisper);
    expect(saved).toEqual({
      id: "stt",
      name: "Speech API",
      kind: "transcription",
      auth: "api_key",
      connected: true,
      baseUrl: "https://stt.example/v1",
      transcriptionApi: "transcriptions",
      models: ["whisper-1", "gpt-4o-transcribe"],
    });
    expect(JSON.stringify(await providers.list())).not.toContain("test-stt-key");
    expect(await providers.token("stt")).toBe("test-stt-key");
    expect((await providers.upstreams()).map((rule) => rule.host)).toContain("stt.example");
    // A keyless endpoint (a local server) is connected too.
    const local = await providers.save({ ...whisper, id: "local", apiKey: undefined, baseUrl: "http://stt.local/v1" });
    expect(local.connected).toBe(true);
    expect(await providers.token("local")).toBe("");
  });

  it("validates the API and refuses fields that belong to other kinds", async () => {
    await expect(providers.save({ ...whisper, transcriptionApi: undefined })).rejects.toThrow("transcription API");
    await expect(providers.save({ ...whisper, transcriptionApi: "speech" as never })).rejects.toThrow(
      "transcription API",
    );
    await expect(providers.save({ ...whisper, api: "responses" })).rejects.toThrow("transcription API");
    await expect(providers.save({ ...whisper, decisionApi: "systemone" })).rejects.toThrow("decision");
    await expect(providers.save({ ...chat, transcriptionApi: "chat" })).rejects.toThrow("transcription provider");
    await expect(providers.save({ ...whisper, models: [] })).rejects.toThrow("model ID");
    await expect(providers.save({ ...whisper, baseUrl: "ftp://stt.example" })).rejects.toThrow("HTTP or HTTPS");
  });

  it("never changes kind and never sends a saved key to a changed URL", async () => {
    await providers.save(whisper);
    await expect(providers.save({ ...chat, id: "stt" })).rejects.toThrow("cannot change provider type");
    await expect(
      providers.save({ ...whisper, apiKey: undefined, baseUrl: "https://other.example/v1" }),
    ).rejects.toThrow("API key again");
    const moved = await providers.save({ ...whisper, apiKey: "test-new-key", baseUrl: "https://other.example/v1" });
    expect(moved.baseUrl).toBe("https://other.example/v1");
    // Same URL, blank key: the saved key stays.
    await providers.save({
      ...whisper,
      apiKey: undefined,
      baseUrl: "https://other.example/v1",
      transcriptionApi: "chat",
    });
    expect(await providers.token("stt")).toBe("test-new-key");
  });

  it("scans the endpoint's model list like a custom endpoint", async () => {
    await providers.save(gemini);
    const scan = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        Response.json({ data: [{ id: "models/gemini-flash-latest" }, { id: "models/gemini-pro-latest" }] }),
      );
    const result = await providers.scanModels({ id: "gemini-stt", baseUrl: gemini.baseUrl! });
    expect(result.models).toEqual(["models/gemini-flash-latest", "models/gemini-pro-latest"]);
    const [url, init] = scan.mock.calls[0]!;
    expect(String(url)).toBe(`${gemini.baseUrl}/models`);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-gemini-key");
  });
});

describe("routing transcription calls", () => {
  it("passes a multipart upload through unchanged with the provider key, and logs the model field", async () => {
    await providers.save(whisper);
    const upstream = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({ text: "hi" }));
    const { shared, internal, records } = apps(upstream);
    const token = await issue(internal, { id: "audio-app", scopes: ["models"] });
    const request = new Request("http://gateway/v1/audio/transcriptions", {
      method: "POST",
      headers: auth(token, "stt"),
      body: audioForm("gpt-4o-transcribe"),
    });
    const sent = new Uint8Array(await request.clone().arrayBuffer());
    const contentType = request.headers.get("content-type");
    const response = await shared.request(request);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ text: "hi" });
    const [url, init] = upstream.mock.calls[0]!;
    expect(String(url)).toBe("https://stt.example/v1/audio/transcriptions");
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe("Bearer test-stt-key");
    expect(headers.get("content-type")).toBe(contentType);
    expect(headers.has(PROVIDER_HEADER)).toBe(false);
    expect(new Uint8Array(init?.body as ArrayBuffer)).toEqual(sent);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      caller: "audio-app",
      provider: "stt",
      model: "gpt-4o-transcribe",
      status: 200,
      error: null,
    });
  });

  it("sends Chat Completions with input_audio to a chat-API provider and lists its models", async () => {
    await providers.save(gemini);
    const upstream = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) =>
      String(input).endsWith("/models")
        ? Response.json({ data: [{ id: "models/gemini-flash-latest" }] })
        : Response.json({ choices: [{ message: { content: '{"text":"hi"}' } }], usage: { prompt_tokens: 9 } }),
    );
    const { internal, records } = apps(upstream);
    const body = {
      model: "gemini-flash-latest",
      reasoning_effort: "low",
      service_tier: "flex",
      response_format: { type: "json_schema", json_schema: { name: "t", schema: { type: "object" } } },
      messages: [
        { role: "user", content: [{ type: "input_audio", input_audio: { data: "UklGRg==", format: "wav" } }] },
      ],
    };
    const response = await internal.request("/v1/chat/completions", {
      method: "POST",
      headers: { ...auth(STANDIN, "gemini-stt"), "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    await response.json();
    const [url, init] = upstream.mock.calls[0]!;
    expect(String(url)).toBe(`${gemini.baseUrl}/chat/completions`);
    expect(JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer))).toEqual(body);
    expect(records[0]).toMatchObject({ provider: "gemini-stt", model: "gemini-flash-latest", status: 200 });

    const models = await internal.request("/v1/models", { headers: auth(STANDIN, "gemini-stt") });
    expect(models.status).toBe(200);
    expect(String(upstream.mock.calls[1]![0])).toBe(`${gemini.baseUrl}/models`);
  });

  it.each([
    ["POST", "/v1/responses"],
    ["POST", "/v1/embeddings"],
    ["POST", "/v1/audio/speech"],
    ["GET", "/v1/audio/transcriptions"],
    ["POST", "/v1/models"],
    ["POST", "/v1/chat/completions/extra"],
  ])("refuses %s %s for a transcription provider", async (method, path) => {
    await providers.save(whisper);
    const upstream = vi.fn(async () => Response.json({}));
    const { internal, records } = apps(upstream);
    const response = await internal.request(path, {
      method,
      headers: { ...auth(STANDIN, "stt"), "content-type": "application/json" },
      ...(method === "POST" ? { body: "{}" } : {}),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "wrong_provider_type" } });
    expect(upstream).not.toHaveBeenCalled();
    expect(records[0]).toMatchObject({ provider: "stt", status: 400, error: { code: "wrong_provider_type" } });
  });

  it("refuses an upstream override and a caller without the models scope", async () => {
    await providers.save(whisper);
    const upstream = vi.fn(async () => Response.json({}));
    const { internal, shared } = apps(upstream);
    const override = await internal.request("/v1/audio/transcriptions", {
      method: "POST",
      headers: { ...auth(STANDIN, "stt"), [UPSTREAM_HEADER]: "https://stt.example/v1/audio/translations" },
      body: audioForm("whisper-1"),
    });
    expect(override.status).toBe(400);
    expect(await override.json()).toMatchObject({ error: { code: "bad_transcription_request" } });
    const searchOnly = await issue(internal, { id: "search-app", scopes: ["search"] });
    const refused = await shared.request("/v1/audio/transcriptions", {
      method: "POST",
      headers: auth(searchOnly, "stt"),
      body: audioForm("whisper-1"),
    });
    expect(refused.status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("counts against the caller's provider budget", async () => {
    await providers.save(whisper);
    const upstream = vi.fn(async () => Response.json({ text: "hi" }));
    const { internal, shared } = apps(upstream);
    const token = await issue(internal, { id: "capped-app", scopes: ["models"], budget: { providers: { stt: 0 } } });
    const response = await shared.request("/v1/audio/transcriptions", {
      method: "POST",
      headers: auth(token, "stt"),
      body: audioForm("whisper-1"),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "provider_not_allowed" } });
    expect(upstream).not.toHaveBeenCalled();
  });
});

describe("transcription time limits", () => {
  it("waits up to the transcription limit for headers where a chat call would time out at the connect limit", async () => {
    await providers.save(whisper);
    await providers.save(chat);
    vi.useFakeTimers();
    // Defaults: 30 s for headers, 15 minutes for a transcription.
    const upstream = slowUpstream(10 * 60_000);
    const { internal } = apps(upstream);
    const send = (provider: string, path: string) =>
      internal.request(path, {
        method: "POST",
        headers: { ...auth(STANDIN, provider), "content-type": "application/json" },
        body: JSON.stringify({ model: "m" }),
      });
    const chatCall = send("chat", "/v1/chat/completions");
    await reached(upstream, 1);
    await vi.advanceTimersByTimeAsync(29_999);
    await vi.advanceTimersByTimeAsync(1);
    const chatResponse = await chatCall;
    expect(chatResponse.status).toBe(504);
    expect(await chatResponse.json()).toMatchObject({ error: { code: "upstream_timeout" } });

    const transcription = send("stt", "/v1/chat/completions");
    await reached(upstream, 2);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const done = await transcription;
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({ text: "hello" });
  });

  it("cuts a transcription that sends no headers within the transcription limit", async () => {
    await providers.save(whisper);
    vi.useFakeTimers();
    const upstream = slowUpstream(20 * 60_000);
    const { internal, records } = apps(upstream);
    const call = internal.request("/v1/audio/transcriptions", {
      method: "POST",
      headers: auth(STANDIN, "stt"),
      body: audioForm("whisper-1"),
    });
    await reached(upstream, 1);
    await vi.advanceTimersByTimeAsync(14 * 60_000);
    expect(records).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(60_000);
    const response = await call;
    expect(response.status).toBe(504);
    expect(await response.json()).toMatchObject({ error: { code: "upstream_timeout" } });
    expect(records[0]).toMatchObject({ provider: "stt", model: "whisper-1", status: 504 });
  });

  it("uses the transcription limit as a capped caller's ceiling and releases the slot when the call ends", async () => {
    await providers.save(whisper);
    const upstream = slowUpstream(5_000);
    const { internal, shared } = apps(upstream, {
      cappedCallMaxMs: 1_000,
      connectTimeoutMs: 500,
      transcriptionTimeoutMs: 8_000,
    });
    const token = await issue(internal, { id: "one-slot", scopes: ["models"], budget: { providers: { stt: 1 } } });
    vi.useFakeTimers();
    const send = () =>
      shared.request("/v1/audio/transcriptions", {
        method: "POST",
        headers: auth(token, "stt"),
        body: audioForm("whisper-1"),
      });
    const first = send();
    await reached(upstream, 1);
    // Past both the capped-call ceiling and the connect limit, inside the transcription limit.
    await vi.advanceTimersByTimeAsync(1_500);
    // The one slot is held while the first call runs.
    expect((await send()).status).toBe(429);
    await vi.advanceTimersByTimeAsync(3_500);
    const answered = await first;
    expect(answered.status).toBe(200);
    expect(await answered.json()).toEqual({ text: "hello" });
    // The slot came back when the call ended (its body was read to the end).
    const second = send();
    await reached(upstream, 2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await second).status).toBe(200);
  });

  it("reads GATEWAY_TRANSCRIPTION_TIMEOUT_MS and the 30 s connect default", () => {
    const base = { REI_STANDIN: "a-stand-in-token-long-enough" };
    const plain = loadConfig(base);
    expect(plain.connectTimeoutMs).toBe(30_000);
    expect(plain.transcriptionTimeoutMs).toBe(900_000);
    expect(loadConfig({ ...base, GATEWAY_TRANSCRIPTION_TIMEOUT_MS: "120000" }).transcriptionTimeoutMs).toBe(120_000);
    expect(() => loadConfig({ ...base, GATEWAY_TRANSCRIPTION_TIMEOUT_MS: "10" })).toThrow(
      "GATEWAY_TRANSCRIPTION_TIMEOUT_MS",
    );
  });
});

describe("GET /transcription/models", () => {
  it("lists every connected transcription model with its API, on both listeners, for the models scope only", async () => {
    await providers.save(whisper);
    await providers.save(gemini);
    await providers.save(chat);
    await providers.save({
      id: "decide",
      kind: "decision",
      name: "Decide",
      decisionApi: "systemone",
      baseUrl: "https://decide.example/v1",
      models: ["clef"],
    });
    const { internal, shared } = apps(vi.fn());
    expect(scopeFor("/transcription/models")).toBe("models");
    const modelsToken = await issue(internal, { id: "audio-app", scopes: ["models"] });
    const searchToken = await issue(internal, { id: "search-app", scopes: ["search"] });
    expect((await shared.request("/transcription/models")).status).toBe(401);
    expect((await shared.request("/transcription/models", { headers: auth(searchToken) })).status).toBe(403);

    const expected: TranscriptionModelsResponse = {
      models: [
        { id: "stt/whisper-1", provider: "stt", providerName: "Speech API", model: "whisper-1", api: "transcriptions" },
        {
          id: "stt/gpt-4o-transcribe",
          provider: "stt",
          providerName: "Speech API",
          model: "gpt-4o-transcribe",
          api: "transcriptions",
        },
        {
          id: "gemini-stt/gemini-flash-latest",
          provider: "gemini-stt",
          providerName: "Gemini",
          model: "gemini-flash-latest",
          api: "chat",
        },
      ],
    };
    const outside = await shared.request("/transcription/models", { headers: auth(modelsToken) });
    expect(outside.status).toBe(200);
    expect(await outside.json()).toEqual(expected);
    const own = await internal.request("/transcription/models", { headers: auth() });
    expect(await own.json()).toEqual(expected);
    expect(JSON.stringify(expected)).not.toContain("example");
  });
});

describe("multipart model field", () => {
  const encode = async (form: FormData) => {
    const request = new Request("http://x/", { method: "POST", body: form });
    return { body: new Uint8Array(await request.arrayBuffer()), type: request.headers.get("content-type") };
  };

  it("finds the field before or after a file part, and only in a text part", async () => {
    for (const modelFirst of [true, false]) {
      const { body, type } = await encode(audioForm("whisper-1", modelFirst));
      expect(multipartField(body, type, "model")).toBe("whisper-1");
    }
    const tricky = new FormData();
    tricky.append(
      "file",
      new File(['\r\nContent-Disposition: form-data; name="model"\r\n\r\nfake\r\n'], "a.txt", { type: "text/plain" }),
    );
    const { body, type } = await encode(tricky);
    expect(multipartField(body, type, "model")).toBeNull();
    const named = new FormData();
    named.append("model", new File(["not-a-field"], "model.txt"));
    const file = await encode(named);
    expect(multipartField(file.body, file.type, "model")).toBeNull();
  });

  it("reads quoted boundaries, ignores long values and other content types", () => {
    expect(multipartBoundary('multipart/form-data; boundary="a b"')).toBe("a b");
    expect(multipartBoundary("multipart/form-data;boundary=xyz")).toBe("xyz");
    expect(multipartBoundary("application/json")).toBeNull();
    const text = (value: string) =>
      new TextEncoder().encode(`--b\r\nContent-Disposition: form-data; name="model"\r\n\r\n${value}\r\n--b--\r\n`);
    expect(multipartField(text("m-1"), "multipart/form-data; boundary=b", "model")).toBe("m-1");
    expect(multipartField(text("x".repeat(300)), "multipart/form-data; boundary=b", "model")).toBeNull();
    expect(multipartField(text("m-1"), "application/json", "model")).toBeNull();
  });
});
