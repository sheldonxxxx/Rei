// Models that take audio. Transcription providers (docs/adr/0028): saved like custom endpoints, routed by
// x-rei-provider-id, restricted to the audio transcriptions API and given long time limits. Chat models flagged for audio
// input (docs/adr/0029): a per-model flag on Chat Completions endpoints, set by hand or by an audio check. Both are listed
// for callers at GET /transcription/models.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nullLogger } from "@rei/logging";
import {
  type CheckAudioInputResponse,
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
import { DEFAULT_UPSTREAMS } from "../src/core/upstream.ts";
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
  baseUrl: "https://stt.example/v1",
  apiKey: "test-stt-key",
  models: ["whisper-1", "gpt-4o-transcribe"],
};
const gemini: SaveProviderConnectionRequest = {
  id: "gemini",
  kind: "openai-compatible",
  name: "Gemini",
  baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
  apiKey: "test-gemini-key",
  models: ["gemini-flash-latest", "gemini-pro-latest"],
  audioInput: ["gemini-flash-latest"],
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

const audioChat = {
  model: "gemini-flash-latest",
  reasoning_effort: "low",
  service_tier: "flex",
  response_format: { type: "json_schema", json_schema: { name: "t", schema: { type: "object" } } },
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: "Transcribe." },
        { type: "input_audio", input_audio: { data: "UklGRg==", format: "wav" } },
      ],
    },
  ],
};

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

  it("refuses fields that belong to other kinds", async () => {
    await expect(providers.save({ ...whisper, api: "responses" })).rejects.toThrow("audio transcriptions API");
    await expect(providers.save({ ...whisper, api: "chat" })).rejects.toThrow("audio transcriptions API");
    await expect(providers.save({ ...whisper, decisionApi: "systemone" })).rejects.toThrow("decision");
    await expect(providers.save({ ...whisper, audioInput: ["whisper-1"] })).rejects.toThrow("chat provider");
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
    await providers.save({ ...whisper, name: "Renamed", apiKey: undefined, baseUrl: "https://other.example/v1" });
    expect(await providers.token("stt")).toBe("test-new-key");
  });

  it("scans the endpoint's model list like a custom endpoint", async () => {
    await providers.save(whisper);
    const scan = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ data: [{ id: "whisper-1" }, { id: "gpt-4o-transcribe" }] }));
    const result = await providers.scanModels({ id: "stt", baseUrl: whisper.baseUrl! });
    expect(result.models).toEqual(["whisper-1", "gpt-4o-transcribe"]);
    const [url, init] = scan.mock.calls[0]!;
    expect(String(url)).toBe(`${whisper.baseUrl}/models`);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-stt-key");
  });
});

describe("audio input flags on chat models", () => {
  it("saves flags for listed models of chat providers (including Responses and OpenAI), and keeps them when a save omits them", async () => {
    const saved = await providers.save({ ...gemini, audioInput: ["gemini-flash-latest", "unlisted"] });
    expect(saved.audioInput).toEqual(["gemini-flash-latest"]);
    // A model scan or a rename saves without flags: they stay.
    const rescanned = await providers.save({
      ...gemini,
      audioInput: undefined,
      models: ["gemini-flash-latest", "gemini-pro-latest", "gemini-new"],
      modelInfo: { "gemini-new": { contextWindow: 1_000_000 } },
    });
    expect(rescanned.audioInput).toEqual(["gemini-flash-latest"]);
    // A model that is no longer listed loses its flag.
    expect((await providers.save({ ...gemini, audioInput: undefined, models: ["gemini-pro-latest"] })).audioInput).toBe(
      undefined,
    );
    const respSaved = await providers.save({ ...chat, api: "responses", audioInput: ["chat-model"] });
    expect(respSaved.audioInput).toEqual(["chat-model"]);
    const openaiSaved = await providers.save({
      id: "openai",
      kind: "openai",
      name: "OpenAI",
      apiKey: "sk-test",
      audioInput: ["gpt-6.3-astra", "unlisted"],
    });
    expect(openaiSaved.audioInput).toEqual(["gpt-6.3-astra"]);
  });

  it("keeps flags when switching between Chat Completions and Responses, and sets one flag at a time", async () => {
    await providers.save(gemini);
    expect((await providers.setAudioInput("gemini", "gemini-pro-latest", true)).audioInput).toEqual([
      "gemini-flash-latest",
      "gemini-pro-latest",
    ]);
    expect((await providers.setAudioInput("gemini", "gemini-flash-latest", false)).audioInput).toEqual([
      "gemini-pro-latest",
    ]);
    await expect(providers.setAudioInput("gemini", "unlisted", true)).rejects.toThrow("not listed");
    await providers.save({ ...chat, id: "resp", api: "responses" });
    expect((await providers.setAudioInput("resp", "chat-model", true)).audioInput).toEqual(["chat-model"]);
    const switched = await providers.save({ ...gemini, api: "responses", audioInput: undefined });
    expect(switched.audioInput).toEqual(["gemini-pro-latest"]);
    await providers.save({ id: "openai", kind: "openai", name: "OpenAI", apiKey: "sk-test" });
    expect((await providers.setAudioInput("openai", "gpt-6.3-astra", true)).audioInput).toEqual(["gpt-6.3-astra"]);
  });

  it("sets a flag through the admin route only", async () => {
    await providers.save({ ...gemini, audioInput: [] });
    const { internal, shared } = apps(vi.fn());
    const set = (app: typeof internal, token: string) =>
      app.request("/providers/gemini/audio-input", {
        method: "POST",
        headers: { ...auth(token), "content-type": "application/json" },
        body: JSON.stringify({ model: "gemini-pro-latest", enabled: true }),
      });
    const modelsToken = await issue(internal, { id: "audio-app", scopes: ["models"] });
    expect((await set(shared, modelsToken)).status).toBe(404);
    expect((await set(internal, modelsToken)).status).toBe(403);
    const response = await set(internal, STANDIN);
    expect(response.status).toBe(200);
    expect(((await response.json()) as { audioInput: string[] }).audioInput).toEqual(["gemini-pro-latest"]);
  });
});

describe("audio check", () => {
  const check = (internal: ReturnType<typeof apps>["internal"], model: string, id = "gemini") =>
    internal.request(`/providers/${id}/audio-input/check`, {
      method: "POST",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({ model }),
    });

  it("sends a one-second WAV as input_audio, turns the flag on after a reply, and logs the call as Rei's", async () => {
    await providers.save({ ...gemini, audioInput: [] });
    const upstream = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({ choices: [{ message: { content: "A steady tone." } }], usage: { prompt_tokens: 40 } }),
    );
    const { internal, records } = apps(upstream);
    const response = await check(internal, "gemini-pro-latest");
    expect(response.status).toBe(200);
    const result = (await response.json()) as CheckAudioInputResponse;
    expect(result).toMatchObject({ ok: true, message: "A steady tone." });
    expect(result.connection.audioInput).toEqual(["gemini-pro-latest"]);
    expect((await providers.list()).find((row) => row.id === "gemini")?.audioInput).toEqual(["gemini-pro-latest"]);

    const [url, init] = upstream.mock.calls[0]!;
    expect(String(url)).toBe(`${gemini.baseUrl}/chat/completions`);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-gemini-key");
    const sent = JSON.parse(String(init?.body)) as {
      model: string;
      messages: { content: { type: string; input_audio?: { data: string; format: string } }[] }[];
    };
    expect(sent.model).toBe("gemini-pro-latest");
    const audio = sent.messages[0]!.content.find((part) => part.type === "input_audio")!.input_audio!;
    expect(audio.format).toBe("wav");
    const wav = Buffer.from(audio.data, "base64");
    expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(wav.subarray(8, 12).toString("ascii")).toBe("WAVE");
    expect(wav.readUInt32LE(24)).toBe(16_000);
    expect(wav.length).toBe(44 + 32_000); // one second of 16-bit mono
    expect(records[0]).toMatchObject({ caller: "rei", provider: "gemini", model: "gemini-pro-latest", status: 200 });
    expect(records[0]!.usage?.inputTokens).toBe(40);
  });

  it("shows the provider's error, hides authentication errors, and leaves the flag off", async () => {
    await providers.save({ ...gemini, audioInput: [] });
    const responses = [
      Response.json({ error: { message: "Audio input is not supported for this model." } }, { status: 400 }),
      Response.json({ error: { message: "API key test-gemini-key is invalid" } }, { status: 401 }),
      Response.json({ error: { message: "Echoed key test-gemini-key here" } }, { status: 500 }),
      Response.json({ object: "nothing" }),
    ];
    const { internal, records } = apps(vi.fn(async () => responses.shift()!));
    const messages: string[] = [];
    for (let i = 0; i < 4; i++) {
      const result = (await (await check(internal, "gemini-flash-latest")).json()) as CheckAudioInputResponse;
      expect(result.ok).toBe(false);
      messages.push(result.message);
    }
    expect(messages).toEqual([
      "HTTP 400: Audio input is not supported for this model.",
      "HTTP 401: the endpoint refused the API key.",
      "HTTP 500: Echoed key [REDACTED] here",
      "The endpoint answered without a chat reply.",
    ]);
    expect(JSON.stringify(messages)).not.toContain("test-gemini-key");
    expect((await providers.list()).find((row) => row.id === "gemini")?.audioInput).toBe(undefined);
    expect(records.map((record) => record.error?.code)).toEqual(["http_400", "http_401", "http_500", "bad_response"]);
  });

  it("sends a one-second WAV to /responses for OpenAI and custom Responses endpoints", async () => {
    await providers.save({ id: "openai", kind: "openai", name: "OpenAI", apiKey: "sk-live" });
    await providers.save({ ...chat, id: "resp", api: "responses", apiKey: "resp-key" });
    const upstream = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({
        output: [{ type: "message", content: [{ type: "output_text", text: "A 440 Hz tone." }] }],
        usage: { input_tokens: 32, output_tokens: 6 },
      }),
    );
    const { internal, records } = apps(upstream, {
      tokens: { accessToken: async () => "sk-live", status: async () => ({ signedIn: true, accessExpiresInS: null }) },
    });

    const openaiRes = await check(internal, "gpt-6.3-astra", "openai");
    expect(openaiRes.status).toBe(200);
    const openaiBody = (await openaiRes.json()) as CheckAudioInputResponse;
    expect(openaiBody).toMatchObject({ ok: true, message: "A 440 Hz tone." });
    expect(openaiBody.connection.audioInput).toEqual(["gpt-6.3-astra"]);
    const [openaiUrl, openaiInit] = upstream.mock.calls[0]!;
    expect(String(openaiUrl)).toBe("https://api.openai.com/v1/responses");
    const sent = JSON.parse(String(openaiInit?.body)) as {
      model: string;
      store: boolean;
      input: { role: string; content: { type: string; audio_url?: string }[] }[];
    };
    expect(sent.model).toBe("gpt-6.3-astra");
    expect(sent.store).toBe(false);
    const audioPart = sent.input[0]!.content.find((part) => part.type === "input_audio")!;
    expect(audioPart.audio_url?.startsWith("data:audio/wav;base64,")).toBe(true);
    expect(records[0]).toMatchObject({ caller: "rei", provider: "openai", model: "gpt-6.3-astra", status: 200 });

    const respRes = await check(internal, "chat-model", "resp");
    expect(respRes.status).toBe(200);
    expect(((await respRes.json()) as CheckAudioInputResponse).connection.audioInput).toEqual(["chat-model"]);
    expect(String(upstream.mock.calls[1]![0])).toBe("https://chat.example/v1/responses");
  });

  it("refuses models that cannot take audio", async () => {
    await providers.save(whisper);
    await providers.save({ ...gemini, audioInput: [] });
    const upstream = vi.fn();
    const { internal } = apps(upstream);
    expect((await check(internal, "whisper-1", "stt")).status).toBe(400);
    expect((await check(internal, "unlisted")).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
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

  it("passes a Chat Completions call with input_audio to a flagged chat model unchanged", async () => {
    await providers.save(gemini);
    const upstream = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({ choices: [{ message: { content: '{"text":"hi"}' } }], usage: { prompt_tokens: 9 } }),
    );
    const { internal, records } = apps(upstream);
    const response = await internal.request("/v1/chat/completions", {
      method: "POST",
      headers: { ...auth(STANDIN, "gemini"), "content-type": "application/json" },
      body: JSON.stringify(audioChat),
    });
    expect(response.status).toBe(200);
    await response.json();
    const [url, init] = upstream.mock.calls[0]!;
    expect(String(url)).toBe(`${gemini.baseUrl}/chat/completions`);
    expect(JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer))).toEqual(audioChat);
    expect(records[0]).toMatchObject({ provider: "gemini", model: "gemini-flash-latest", status: 200 });
  });

  it.each([
    ["POST", "/v1/responses"],
    ["POST", "/v1/embeddings"],
    ["POST", "/v1/audio/speech"],
    ["GET", "/v1/audio/transcriptions"],
    ["POST", "/v1/models"],
    ["POST", "/v1/chat/completions"],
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
  it("gives a Chat Completions call with input_audio the transcription limit; a call without audio waits the model header limit", async () => {
    await providers.save(gemini);
    vi.useFakeTimers();
    // Defaults: 5 minutes for a model call's headers, 15 minutes for audio.
    const upstream = slowUpstream(10 * 60_000);
    const { internal } = apps(upstream);
    const send = (body: unknown) =>
      internal.request("/v1/chat/completions", {
        method: "POST",
        headers: { ...auth(STANDIN, "gemini"), "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const chatCall = send({ model: "gemini-flash-latest", messages: [{ role: "user", content: "hi" }] });
    await reached(upstream, 1);
    await vi.advanceTimersByTimeAsync(300_000);
    const chatResponse = await chatCall;
    expect(chatResponse.status).toBe(504);
    expect(await chatResponse.json()).toMatchObject({ error: { code: "gateway_start_timeout" } });

    const audioCall = send(audioChat);
    await reached(upstream, 2);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const done = await audioCall;
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({ text: "hello" });
  });

  it("gives a Responses call with input_audio the transcription limit", async () => {
    await providers.save({
      id: "openai",
      kind: "openai",
      name: "OpenAI",
      apiKey: "sk-test",
      audioInput: ["gpt-6.3-astra"],
    });
    vi.useFakeTimers();
    const upstream = slowUpstream(10 * 60_000);
    const { internal } = apps(upstream, {
      upstreams: DEFAULT_UPSTREAMS,
      tokens: { accessToken: async () => "sk-test", status: async () => ({ signedIn: true, accessExpiresInS: null }) },
    });
    const send = (body: unknown) =>
      internal.request("/v1/responses", {
        method: "POST",
        headers: { ...auth(STANDIN, "openai"), "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const textOnly = send({
      model: "gpt-6.3-astra",
      input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }],
    });
    await reached(upstream, 1);
    await vi.advanceTimersByTimeAsync(300_000);
    expect((await textOnly).status).toBe(504);

    const withAudio = send({
      model: "gpt-6.3-astra",
      input: [
        {
          role: "user",
          content: [
            { type: "input_text", text: "listen" },
            { type: "input_audio", audio_url: "data:audio/wav;base64,UklGRg==" },
          ],
        },
      ],
    });
    await reached(upstream, 2);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const done = await withAudio;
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
    expect(plain.modelHeaderTimeoutMs).toBe(300_000);
    expect(plain.modelIdleTimeoutMs).toBe(900_000);
    expect(plain.transcriptionTimeoutMs).toBe(900_000);
    expect(loadConfig({ ...base, GATEWAY_TRANSCRIPTION_TIMEOUT_MS: "120000" }).transcriptionTimeoutMs).toBe(120_000);
    expect(loadConfig({ ...base, GATEWAY_MODEL_HEADER_TIMEOUT_MS: "120000" }).modelHeaderTimeoutMs).toBe(120_000);
    expect(loadConfig({ ...base, GATEWAY_MODEL_IDLE_TIMEOUT_MS: "120000" }).modelIdleTimeoutMs).toBe(120_000);
    expect(() => loadConfig({ ...base, GATEWAY_MODEL_HEADER_TIMEOUT_MS: "10" })).toThrow(
      "GATEWAY_MODEL_HEADER_TIMEOUT_MS",
    );
    expect(() => loadConfig({ ...base, GATEWAY_MODEL_IDLE_TIMEOUT_MS: "10" })).toThrow("GATEWAY_MODEL_IDLE_TIMEOUT_MS");
    expect(() => loadConfig({ ...base, GATEWAY_TRANSCRIPTION_TIMEOUT_MS: "10" })).toThrow(
      "GATEWAY_TRANSCRIPTION_TIMEOUT_MS",
    );
  });
});

describe("GET /transcription/models", () => {
  it("lists transcription models and audio-flagged chat models, on both listeners, for the models scope only", async () => {
    await providers.save(whisper);
    await providers.save(gemini);
    await providers.save({ ...chat, api: "responses", audioInput: ["chat-model"] });
    await providers.save({
      id: "openai",
      kind: "openai",
      name: "OpenAI",
      apiKey: "sk-test",
      audioInput: ["gpt-6.3-astra"],
    });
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
        // Only the flagged Gemini model: gemini-pro-latest takes no audio until it is flagged.
        {
          id: "gemini/gemini-flash-latest",
          provider: "gemini",
          providerName: "Gemini",
          model: "gemini-flash-latest",
          api: "chat",
        },
        {
          id: "chat/chat-model",
          provider: "chat",
          providerName: "Chat",
          model: "chat-model",
          api: "responses",
        },
        {
          id: "openai/gpt-6.3-astra",
          provider: "openai",
          providerName: "OpenAI",
          model: "gpt-6.3-astra",
          api: "responses",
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

it("forwards audio uploads that carry Expect: 100-continue over real fetch", async () => {
  const { createServer } = await import("node:http");
  let seenExpect: string | undefined;
  const upstream = createServer((req, res) => {
    seenExpect = req.headers.expect;
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ text: "ok" }));
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  try {
    await providers.save({
      id: "local-stt",
      kind: "transcription",
      name: "Local STT",
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      apiKey: "test-stt-key",
      models: ["whisper-1"],
    });
    const { internal } = apps(globalThis.fetch);
    const form = audioForm("whisper-1", true);
    const response = await internal.request("/v1/audio/transcriptions", {
      method: "POST",
      headers: { ...auth(STANDIN, "local-stt"), expect: "100-continue" },
      body: form,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ text: "ok" });
    expect(seenExpect).toBeUndefined();
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});
