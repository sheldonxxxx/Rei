// The Gemini provider (docs/adr/0030): one connection and one AI Studio key for chat (Google's OpenAI-compatible Chat
// Completions), audio input and images (Google's Interactions API through POST /images).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nullLogger } from "@rei/logging";
import {
  type CheckImageModelResponse,
  type GatewayCallRecord,
  GEMINI_BASE_URL,
  type ImageModelsResponse,
  type ImageResponse,
  PROVIDER_HEADER,
  type SaveProviderConnectionRequest,
  type TranscriptionModelsResponse,
  UPSTREAM_HEADER,
} from "@rei/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GEMINI_API_REVISION } from "../src/core/gemini-images.ts";
import { codexImageFields, geminiResponseFormat, type ImageRender, parseImageOptions } from "../src/core/images.ts";
import { createGatewayApps } from "../src/core/proxy.ts";
import { createRedactor } from "../src/core/redact.ts";
import type { CodexImagesSetup, GatewayDeps } from "../src/core/types.ts";
import { codexImages } from "../src/node/codex-images.ts";
import { FileCredentialStore } from "../src/node/credstore.ts";
import { FileProviderManager, splitGeminiModels } from "../src/node/providers.ts";
import { FileSecretStore } from "../src/node/secretstore.ts";
import { noopCallLog } from "./noop-calls.ts";

let dir: string;
let providers: FileProviderManager;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rei-gemini-"));
  providers = new FileProviderManager(
    join(dir, "secret", "providers.json"),
    new FileCredentialStore(join(dir, "secret", "credentials.json")),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const STANDIN = "test-standin-token";
const KEY = "test-gemini-studio-key";
const gemini: SaveProviderConnectionRequest = {
  id: "gem",
  kind: "gemini",
  name: "Gemini",
  apiKey: KEY,
  models: ["gemini-3-flash", "gemini-3-pro"],
  imageModels: ["gemini-nano-banana-3"],
};
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]).toString("base64");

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
    imageSleep: async () => {},
    ...extra,
  });
  return { ...built, records };
}

const auth = (provider?: string) => ({
  authorization: `Bearer ${STANDIN}`,
  ...(provider ? { [PROVIDER_HEADER]: provider } : {}),
});
const post = (app: ReturnType<typeof apps>["internal"], path: string, body: unknown, headers = auth()) =>
  app.request(path, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const interaction = (extra: Record<string, unknown> = {}) =>
  Response.json({
    status: "completed",
    steps: [
      { type: "thought", content: [] },
      { type: "model_output", content: [{ type: "image", mime_type: "image/png", data: PNG }] },
    ],
    usage: { total_input_tokens: 14, total_output_tokens: 1290, total_thought_tokens: 627, total_cached_tokens: 3 },
    ...extra,
  });

describe("saving a Gemini provider", () => {
  it("defaults the base URL, keeps the key write-only, and keeps image models apart from chat models", async () => {
    const saved = await providers.save(gemini);
    expect(saved).toEqual({
      id: "gem",
      name: "Gemini",
      kind: "gemini",
      auth: "api_key",
      connected: true,
      baseUrl: GEMINI_BASE_URL,
      models: ["gemini-3-flash", "gemini-3-pro"],
      imageModels: ["gemini-nano-banana-3"],
    });
    expect(JSON.stringify(await providers.list())).not.toContain(KEY);
    expect(await providers.token("gem")).toBe(KEY);
    // A save that omits the image models keeps them.
    const renamed = await providers.save({ ...gemini, name: "Google", apiKey: undefined, imageModels: undefined });
    expect(renamed.imageModels).toEqual(["gemini-nano-banana-3"]);
    // A save that omits chat models keeps them too; an explicit empty list still clears them.
    const keptModels = await providers.save({
      id: "gem",
      kind: "gemini",
      name: "Google Renamed",
      models: undefined,
      imageModels: undefined,
    });
    expect(keptModels.models).toEqual(["gemini-3-flash", "gemini-3-pro"]);
    expect(keptModels.imageModels).toEqual(["gemini-nano-banana-3"]);
    const clearedModels = await providers.save({
      id: "gem",
      kind: "gemini",
      name: "Google Image Only",
      models: [],
      imageModels: undefined,
    });
    expect(clearedModels.models).toEqual([]);
  });

  it("needs a key, never sends a saved key to a changed base URL, and reserves the codex id", async () => {
    await expect(providers.save({ ...gemini, apiKey: undefined })).rejects.toThrow("API key is required");
    await providers.save(gemini);
    await expect(
      providers.save({ ...gemini, apiKey: undefined, baseUrl: "http://127.0.0.1:9/v1beta" }),
    ).rejects.toThrow("API key again");
    await expect(providers.save({ ...gemini, id: "codex" })).rejects.toThrow("reserved");
    await expect(providers.save({ ...gemini, api: "responses" })).rejects.toThrow("AI Studio API key");
    await expect(
      providers.save({
        id: "x",
        kind: "openai-compatible",
        name: "X",
        baseUrl: "https://x.example/v1",
        models: ["m"],
        imageModels: ["i"],
      }),
    ).rejects.toThrow("Only a Gemini provider");
  });

  it("flags audio input on its chat models like a Chat Completions endpoint", async () => {
    const saved = await providers.save({ ...gemini, audioInput: ["gemini-3-flash", "gemini-nano-banana-3"] });
    expect(saved.audioInput).toEqual(["gemini-3-flash"]);
    const { internal } = apps(vi.fn());
    const listed = (await (
      await internal.request("/transcription/models", { headers: auth() })
    ).json()) as TranscriptionModelsResponse;
    expect(listed.models).toEqual([
      { id: "gem/gemini-3-flash", provider: "gem", providerName: "Gemini", model: "gemini-3-flash", api: "chat" },
    ]);
  });
});

describe("scanning Gemini models", () => {
  const list = {
    models: [
      {
        name: "models/gemini-3-flash",
        supportedGenerationMethods: ["generateContent"],
        inputTokenLimit: 1048576,
        outputTokenLimit: 65536,
      },
      {
        name: "models/gemini-nano-banana-3",
        supportedGenerationMethods: ["generateContent"],
        inputTokenLimit: 65536,
        outputTokenLimit: 32768,
      },
      { name: "models/gemini-3.1-flash-image", supportedGenerationMethods: ["generateContent"] },
      { name: "models/gemini-3-flash-tts", supportedGenerationMethods: ["generateContent"] },
      { name: "models/lyria-3", supportedGenerationMethods: ["generateContent"] },
      { name: "models/gemini-robotics-er", supportedGenerationMethods: ["generateContent"] },
      { name: "models/gemini-3-computer-use", supportedGenerationMethods: ["generateContent"] },
      { name: "models/text-embedding-005", supportedGenerationMethods: ["embedContent"] },
    ],
  };

  it("keeps generateContent models, strips the prefix, splits chat from image models, and reads the limits", () => {
    expect(splitGeminiModels(list)).toEqual({
      models: ["gemini-3-flash"],
      imageModels: ["gemini-nano-banana-3", "gemini-3.1-flash-image"],
      otherModels: ["gemini-3-flash-tts", "lyria-3", "gemini-robotics-er", "gemini-3-computer-use"],
      modelInfo: {
        "gemini-3-flash": { contextWindow: 1048576, maxTokens: 65536 },
        "gemini-nano-banana-3": { contextWindow: 65536, maxTokens: 32768 },
      },
    });
  });

  it("scans a new Gemini provider through the admin route with Google's native key header", async () => {
    const scan = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (_url, init) =>
        new Headers(init?.headers).get("x-goog-api-key") === KEY
          ? Response.json(list)
          : new Response(null, { status: 401 }),
      );
    const { internal } = apps(scan);
    const response = await post(internal, "/providers/scan", { kind: "gemini", baseUrl: GEMINI_BASE_URL, apiKey: KEY });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      models: ["gemini-3-flash"],
      imageModels: ["gemini-nano-banana-3", "gemini-3.1-flash-image"],
    });
    const [url, init] = scan.mock.calls[0]!;
    expect(String(url)).toBe(`${GEMINI_BASE_URL}/models?pageSize=1000`);
    expect(new Headers(init?.headers).get("x-goog-api-key")).toBe(KEY);
    expect(new Headers(init?.headers).get("authorization")).toBeNull();
    // A saved connection is scanned with its saved key.
    await providers.save(gemini);
    await providers.scanModels({ id: "gem", baseUrl: GEMINI_BASE_URL });
    expect(new Headers(scan.mock.calls[1]![1]?.headers).get("x-goog-api-key")).toBe(KEY);
  });
});

describe("Gemini chat through the gateway", () => {
  it("routes Chat Completions to {base}/openai with the Bearer key and streams it back", async () => {
    await providers.save(gemini);
    const sse =
      'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":2}}\n\ndata: [DONE]\n\n';
    const upstream = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(sse, { headers: { "content-type": "text/event-stream" } }),
    );
    const { internal, records } = apps(upstream);
    const body = { model: "gemini-3-flash", stream: true, messages: [{ role: "user", content: "hello" }] };
    const response = await post(internal, "/v1/chat/completions", body, auth("gem"));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(sse);
    const [url, init] = upstream.mock.calls[0]!;
    expect(String(url)).toBe(`${GEMINI_BASE_URL}/openai/chat/completions`);
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${KEY}`);
    expect(records[0]).toMatchObject({ provider: "gem", model: "gemini-3-flash", status: 200 });
    expect(records[0]!.usage).toMatchObject({ inputTokens: 5, outputTokens: 2 });
  });

  it("proxies the model list, refuses other paths and an upstream override", async () => {
    await providers.save(gemini);
    const upstream = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({ data: [] }));
    const { internal } = apps(upstream);
    expect((await internal.request("/v1/models", { headers: auth("gem") })).status).toBe(200);
    expect(String(upstream.mock.calls[0]![0])).toBe(`${GEMINI_BASE_URL}/openai/models`);
    for (const path of ["/v1/responses", "/v1/images/generations", "/v1/embeddings"]) {
      const refused = await post(internal, path, { model: "gemini-3-flash" }, auth("gem"));
      expect([refused.status, ((await refused.json()) as { error: { code: string } }).error.code]).toEqual([
        400,
        "wrong_provider_type",
      ]);
    }
    const named = await post(internal, "/v1/chat/completions", { model: "gemini-3-flash" }, {
      ...auth("gem"),
      [UPSTREAM_HEADER]: `${GEMINI_BASE_URL}/openai/chat/completions`,
    } as ReturnType<typeof auth>);
    expect(named.status).toBe(400);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("gives a call with input_audio the long limits, as for Chat Completions endpoints", async () => {
    await providers.save({ ...gemini, audioInput: ["gemini-3-flash"] });
    const upstream = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(Response.json({ choices: [{ message: { content: "ok" } }] })), 60);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
    );
    const { internal } = apps(upstream, {
      connectTimeoutMs: 20,
      modelHeaderTimeoutMs: 20,
      transcriptionTimeoutMs: 5_000,
    });
    const audio = {
      model: "gemini-3-flash",
      messages: [
        { role: "user", content: [{ type: "input_audio", input_audio: { data: "UklGRg==", format: "wav" } }] },
      ],
    };
    expect((await post(internal, "/v1/chat/completions", audio, auth("gem"))).status).toBe(200);
    const text = { model: "gemini-3-flash", messages: [{ role: "user", content: "hi" }] };
    expect((await post(internal, "/v1/chat/completions", text, auth("gem"))).status).toBe(504);
  });
});

describe("image options", () => {
  it("makes a transparent background PNG and refuses it with JPEG", () => {
    expect(parseImageOptions({ background: "transparent" })).toEqual({ background: "transparent", format: "png" });
    expect(parseImageOptions({ background: "transparent", format: "webp" })).toEqual({
      background: "transparent",
      format: "webp",
    });
    expect(() => parseImageOptions({ background: "transparent", format: "jpeg" })).toThrow("PNG or WebP");
    expect(() => parseImageOptions({ aspectRatio: "1:8" })).toThrow("aspect ratio");
    expect(() => parseImageOptions({ size: "big" })).toThrow("no field");
  });

  it("maps Gemini options, reporting quality and WebP as not applied", () => {
    expect(geminiResponseFormat({})).toEqual({ format: { type: "image" }, applied: {}, notApplied: [] });
    expect(
      geminiResponseFormat({
        aspectRatio: "16:9",
        resolution: "2K",
        format: "webp",
        background: "transparent",
        quality: "high",
      }),
    ).toEqual({
      format: {
        type: "image",
        aspect_ratio: "16:9",
        image_size: "2K",
        mime_type: "image/png",
        background: "transparent",
      },
      applied: { aspectRatio: "16:9", resolution: "2K", format: "png", background: "transparent" },
      notApplied: [
        { option: "format", reason: expect.stringContaining("WebP") },
        { option: "quality", reason: "Gemini has no quality setting." },
      ],
    });
  });

  it("keeps today's Codex request when no option is set, and maps a ratio to the nearest size", () => {
    expect(codexImageFields({}).fields).toEqual({ size: "1024x1024", quality: "auto", background: "opaque" });
    const wide = codexImageFields({
      aspectRatio: "16:9",
      resolution: "2K",
      format: "webp",
      background: "transparent",
      quality: "high",
    });
    expect(wide.fields).toEqual({
      size: "1536x1024",
      quality: "high",
      background: "transparent",
      output_format: "webp",
    });
    expect(wide.applied).toEqual({ aspectRatio: "3:2", format: "webp", background: "transparent", quality: "high" });
    expect(wide.notApplied.map((entry) => entry.option)).toEqual(["aspectRatio", "resolution"]);
    expect(codexImageFields({ aspectRatio: "9:16" }).fields.size).toBe("1024x1536");
    expect(codexImageFields({ aspectRatio: "2:3" }).notApplied).toEqual([]);
  });

  it("sends the Codex fields to the Codex endpoint", async () => {
    const upstream = vi.fn(async (_url, _request) => Response.json({ data: [{ b64_json: PNG }] }));
    const render = codexImages(async () => "fixture-token", upstream as unknown as typeof fetch);
    const result = await render({
      model: "gpt-image-2",
      prompt: "draw",
      references: [{ type: "image/png", base64: "AQID" }],
      options: { aspectRatio: "3:2", format: "png", background: "transparent" },
      signal: new AbortController().signal,
    });
    expect(result.mimeType).toBe("image/png");
    expect(String(upstream.mock.calls[0]![0])).toBe("https://chatgpt.com/backend-api/codex/images/edits");
    expect(JSON.parse(upstream.mock.calls[0]![1].body)).toEqual({
      prompt: "draw",
      model: "gpt-image-2",
      n: 1,
      size: "1536x1024",
      quality: "auto",
      background: "transparent",
      output_format: "png",
      images: [{ image_url: "data:image/png;base64,AQID" }],
    });
  });
});

describe("POST /images with Gemini", () => {
  const request = {
    model: "gem/gemini-nano-banana-3",
    prompt: "a sticker of a fox",
    references: [{ type: "image/png", base64: "AQID" }],
    options: { aspectRatio: "16:9", resolution: "2K", background: "transparent", quality: "high" },
  };

  it("sends one Interactions call with store false, the pinned revision and only the options that were set", async () => {
    await providers.save(gemini);
    const upstream = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => interaction());
    const { internal, records } = apps(upstream);
    const response = await post(internal, "/images", request);
    expect(response.status).toBe(200);
    const body = (await response.json()) as ImageResponse;
    expect(body).toEqual({
      image: PNG,
      mimeType: "image/png",
      applied: { aspectRatio: "16:9", resolution: "2K", format: "png", background: "transparent" },
      notApplied: [{ option: "quality", reason: "Gemini has no quality setting." }],
      usage: { inputTokens: 14, outputTokens: 1917, cachedInputTokens: 3 },
    });
    const [url, init] = upstream.mock.calls[0]!;
    expect(String(url)).toBe(`${GEMINI_BASE_URL}/interactions`);
    const headers = new Headers(init?.headers);
    expect(headers.get("x-goog-api-key")).toBe(KEY);
    expect(headers.get("api-revision")).toBe(GEMINI_API_REVISION);
    expect(headers.get("authorization")).toBeNull();
    expect(JSON.parse(String(init?.body))).toEqual({
      model: "gemini-nano-banana-3",
      store: false,
      input: [
        { type: "text", text: "a sticker of a fox" },
        { type: "image", mime_type: "image/png", data: "AQID" },
      ],
      response_format: {
        type: "image",
        aspect_ratio: "16:9",
        image_size: "2K",
        mime_type: "image/png",
        background: "transparent",
      },
    });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      caller: "rei",
      provider: "gem",
      model: "gemini-nano-banana-3",
      status: 200,
      usage: { inputTokens: 14, outputTokens: 1917, cachedInputTokens: 3 },
      error: null,
    });
    // A request with no options sends a bare response_format.
    await post(internal, "/images", { model: request.model, prompt: "fox" });
    expect(JSON.parse(String(upstream.mock.calls[1]![1]?.body)).response_format).toEqual({ type: "image" });
  });

  it("reports Gemini's text when no image came back", async () => {
    await providers.save(gemini);
    const refusal = Response.json({
      steps: [{ type: "model_output", content: [{ type: "text", text: "I can't draw real people." }] }],
    });
    const { internal } = apps(vi.fn(async () => refusal));
    const response = await post(internal, "/images", request);
    const error = ((await response.json()) as { error: { code: string; message: string } }).error;
    expect([response.status, error.code]).toEqual([502, "image_missing"]);
    expect(error.message).toContain("I can't draw real people.");
  });

  it("retries a 503 twice, then answers busy", async () => {
    await providers.save(gemini);
    const busy = () => Response.json({ error: { message: "high demand", status: "UNAVAILABLE" } }, { status: 503 });
    const sleeps: number[] = [];
    const upstream = vi
      .fn()
      .mockImplementationOnce(async () => busy())
      .mockImplementationOnce(async () => interaction());
    const recovered = apps(upstream as unknown as typeof fetch, {
      imageSleep: async (ms) => void sleeps.push(ms),
    });
    expect((await post(recovered.internal, "/images", request)).status).toBe(200);
    expect(sleeps).toEqual([5_000]);
    const always = vi.fn(async () => busy());
    const { internal, records } = apps(always as unknown as typeof fetch);
    const response = await post(internal, "/images", request);
    expect([response.status, ((await response.json()) as { error: { code: string } }).error.code]).toEqual([
      503,
      "image_busy",
    ]);
    expect(always).toHaveBeenCalledTimes(3);
    expect(records.at(-1)).toMatchObject({ status: 503, error: { code: "image_busy" } });
  });

  it.each([
    [429, { error: { message: "quota", status: "RESOURCE_EXHAUSTED" } }, 429, "image_rate_limited"],
    [400, { error: { message: "quota", status: "RESOURCE_EXHAUSTED" } }, 429, "image_rate_limited"],
    [401, { error: { message: `API key ${KEY} not valid` } }, 401, "image_sign_in_required"],
    [403, { error: { message: "permission denied" } }, 401, "image_sign_in_required"],
    [400, { error: { message: "The request was blocked for safety reasons." } }, 422, "image_blocked"],
    [500, { error: { message: `internal error near ${KEY}` } }, 502, "image_failed"],
  ])("maps HTTP %i to %s", async (status, body, expected, code) => {
    await providers.save(gemini);
    const { internal } = apps(vi.fn(async () => Response.json(body, { status })));
    const response = await post(internal, "/images", request);
    const text = await response.text();
    expect(response.status).toBe(expected);
    expect(JSON.parse(text).error.code).toBe(code);
    expect(text).not.toContain(KEY);
  });

  it("treats a failed interaction with a safety reason as blocked", async () => {
    await providers.save(gemini);
    const failed = Response.json({ status: "failed", error: { message: "Blocked by safety filters" } });
    const { internal } = apps(vi.fn(async () => failed));
    const response = await post(internal, "/images", request);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe("image_blocked");
  });

  it("refuses an oversized response and gives up at the time limit", async () => {
    await providers.save(gemini);
    const huge = new Response(
      new ReadableStream({
        start(controller) {
          const chunk = new Uint8Array(1024 * 1024).fill(65);
          for (let i = 0; i < 45; i++) controller.enqueue(chunk);
          controller.close();
        },
      }),
    );
    const big = apps(vi.fn(async () => huge));
    const tooBig = await post(big.internal, "/images", request);
    expect([tooBig.status, ((await tooBig.json()) as { error: { code: string } }).error.code]).toEqual([
      502,
      "image_size",
    ]);
    const hang = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))),
        ),
    );
    const slow = apps(hang as unknown as typeof fetch, { imageTimeoutMs: 30 });
    const timedOut = await post(slow.internal, "/images", request);
    expect([timedOut.status, ((await timedOut.json()) as { error: { code: string } }).error.code]).toEqual([
      504,
      "image_timeout",
    ]);
  });

  it("refuses unknown models, chat models and other connections", async () => {
    await providers.save(gemini);
    const upstream = vi.fn();
    const { internal } = apps(upstream);
    for (const model of [
      "gem/gemini-3-flash",
      "gem/unknown",
      "other/gemini-nano-banana-3",
      "codex/gpt-image-2",
      "plain",
    ]) {
      const response = await post(internal, "/images", { ...request, model });
      expect(response.status).toBe(400);
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it("counts against the caller's budget for the provider", async () => {
    await providers.save(gemini);
    let release!: () => void;
    const upstream = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          release = () => resolve(interaction());
        }),
    );
    const { internal } = apps(upstream as unknown as typeof fetch, {
      reiBudget: { providers: { gem: 1 }, defaultProvider: null, search: null, embeddings: null, reads: null },
    });
    const first = post(internal, "/images", request);
    await vi.waitFor(() => expect(upstream).toHaveBeenCalledTimes(1));
    const second = await post(internal, "/images", request);
    expect(second.status).toBe(429);
    release();
    expect((await first).status).toBe(200);
  });
});

describe("GET /image/models and the image check", () => {
  const setup = (signedIn: boolean): CodexImagesSetup => ({
    status: async () => ({ enabled: true, signedIn, pending: false }),
    start: async () => ({ userCode: "", verificationUrl: "" }),
    cancel: () => {},
    signOut: async () => {},
  });
  const render: ImageRender = async () => ({
    bytes: new Uint8Array([1]),
    mimeType: "image/png",
    applied: {},
    notApplied: [],
    usage: null,
  });

  it("lists Codex only while it is signed in, and every Gemini image model, without keys or URLs", async () => {
    await providers.save(gemini);
    const read = async (signedIn: boolean) => {
      const { internal } = apps(vi.fn(), { codexImages: render, codexImagesSetup: setup(signedIn) });
      const response = await internal.request("/image/models", { headers: auth() });
      return { text: await response.clone().text(), body: (await response.json()) as ImageModelsResponse };
    };
    const signedOut = await read(false);
    expect(signedOut.body.models).toEqual([
      {
        id: "gem/gemini-nano-banana-3",
        provider: "gem",
        providerName: "Gemini",
        model: "gemini-nano-banana-3",
        edits: true,
      },
    ]);
    expect(signedOut.text).not.toContain(KEY);
    expect(signedOut.text).not.toContain("googleapis");
    const signedIn = await read(true);
    expect(signedIn.body.models[0]).toEqual({
      id: "codex/gpt-image-2",
      provider: "codex",
      providerName: "OpenAI",
      model: "gpt-image-2",
      edits: true,
    });
  });

  it("makes one 1K image for a Gemini image model and logs it as Rei's call", async () => {
    await providers.save(gemini);
    const upstream = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => interaction());
    const { internal, records } = apps(upstream);
    const response = await post(internal, "/providers/gem/image-check", { model: "gemini-nano-banana-3" });
    expect((await response.json()) as CheckImageModelResponse).toEqual({
      ok: true,
      message: "Gemini returned an image.",
      image: PNG,
      mimeType: "image/png",
    });
    expect(JSON.parse(String(upstream.mock.calls[0]![1]?.body)).response_format).toEqual({
      type: "image",
      aspect_ratio: "1:1",
      image_size: "1K",
    });
    expect(records[0]).toMatchObject({ caller: "rei", provider: "gem", status: 200 });
    const failed = apps(vi.fn(async () => Response.json({ error: { message: `bad key ${KEY}` } }, { status: 401 })));
    const refusal = (await (
      await post(failed.internal, "/providers/gem/image-check", { model: "gemini-nano-banana-3" })
    ).json()) as CheckImageModelResponse;
    expect(refusal.ok).toBe(false);
    expect(refusal.message).not.toContain(KEY);
    expect((await post(internal, "/providers/gem/image-check", { model: "gemini-3-flash" })).status).toBe(400);
  });
});
