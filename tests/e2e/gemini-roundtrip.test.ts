// End to end for the Gemini provider: the real control plane (a child process, gateway mode) and the real gateway app,
// with a fake Gemini on loopback. The gateway's outbound fetch sends Google's API base to it. One AI Studio key serves
// chat (through Google's OpenAI-compatible path) and images (through the Interactions API).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GEMINI_BASE_URL } from "@rei/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type Rig, startRig } from "../../apps/gateway/test/rig.ts";
import { type Child, setUpAccount, startChild } from "../../apps/server/test/helpers/child.ts";
import { until } from "../../apps/server/test/helpers/client.ts";

const KEY = "gemini-e2e-key-0123456789";
// The smallest valid PNG: 1×1, RGBA.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

interface Seen {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  json: Record<string, unknown> | null;
}

/** A fake Gemini: Chat Completions under /openai, image interactions at /interactions. */
async function startFakeGemini() {
  const seen: Seen[] = [];
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    const json = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    const path = new URL(req.url ?? "/", "http://fake").pathname;
    seen.push({ method: req.method ?? "", path, headers: req.headers, json });
    if (req.method === "POST" && path === "/openai/chat/completions") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (body: unknown) => res.write(`data: ${JSON.stringify(body)}\n\n`);
      const base = { id: "chatcmpl-e2e", object: "chat.completion.chunk", created: 1, model: json?.model };
      chunk({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "gemini says hi" } }] });
      chunk({
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 },
      });
      res.end("data: [DONE]\n\n");
      return;
    }
    if (req.method === "POST" && path === "/interactions") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "interaction-e2e",
          status: "completed",
          steps: [
            {
              type: "model_output",
              content: [{ type: "image", mime_type: "image/png", data: PNG.toString("base64") }],
            },
          ],
          usage: {
            total_input_tokens: 14,
            total_output_tokens: 1290,
            total_thought_tokens: 627,
            total_cached_tokens: 0,
          },
        }),
      );
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: 404, message: `no fake for ${req.method} ${path}` } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, seen, stop: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

let rig: Rig | undefined;
let child: Child | undefined;
let dir: string | undefined;
let gemini: Awaited<ReturnType<typeof startFakeGemini>> | undefined;

afterEach(async () => {
  await child?.stop().catch(() => {});
  await rig?.stop();
  await gemini?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
  child = rig = dir = gemini = undefined;
});

async function start() {
  const fake = await startFakeGemini();
  gemini = fake;
  rig = await startRig({
    fetch: (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      return fetch(url.startsWith(GEMINI_BASE_URL) ? fake.url + url.slice(GEMINI_BASE_URL.length) : url, init);
    },
  });
  dir = mkdtempSync(join(tmpdir(), "gemini-e2e-"));
  writeFileSync(join(dir, "standin.txt"), rig.standin, { mode: 0o600 });
  child = await startChild(dir, { REI_MODEL_MODE: "gateway", GATEWAY_URL: rig.base, REI_ALLOW_FOLDER_FILES: "1" });
  await setUpAccount(child, dir);
  const saved = await child.client.post("/api/providers", {
    name: "Gemini",
    kind: "gemini",
    apiKey: KEY,
    models: ["gemini-3-flash"],
    imageModels: ["gemini-nano-banana-3"],
  });
  expect(saved.status).toBe(201);
  return { rig, child, fake, provider: saved.body.id as string };
}

describe("end to end: Gemini provider through the gateway", () => {
  it("chats through Google's OpenAI-compatible path with the key, never the stand-in", async () => {
    const { rig, child, fake, provider } = await start();
    // Each agent has its own model: set the default agent's.
    const session = (await child.client.post("/api/sessions", {})).body.session as { id: string; agentId: string };
    const models = await child.client.call("PATCH", `/api/agents/${session.agentId}`, {
      body: { model: `${provider}/gemini-3-flash` },
    });
    expect(models.status).toBe(200);
    const sent = await child.client.post(`/api/sessions/${session.id}/messages`, { requestId: "g-1", text: "hello" });
    expect(sent.status).toBe(200);
    const { d, run } = await until(
      async () => {
        const d = (await child.client.get(`/api/sessions/${session.id}`)).body;
        const run = d.runs.find((r: { id: string }) => r.id === sent.body.runId);
        return run && !["queued", "running"].includes(run.status) ? { d, run } : undefined;
      },
      30_000,
      "the run to finish",
    );
    expect(run.status).toBe("completed");
    const reply = d.messages.find((m: { runId: string; role: string }) => m.runId === run.id && m.role === "assistant");
    expect(reply).toMatchObject({ status: "complete", text: "gemini says hi" });

    const chat = fake.seen.find((s) => s.path === "/openai/chat/completions");
    expect(chat?.json?.model).toBe("gemini-3-flash");
    expect(chat?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(String(chat?.headers.authorization)).not.toContain(rig.standin);
    expect(Object.keys(chat?.headers ?? {}).filter((h) => h.startsWith("x-rei"))).toEqual([]);
    const record = await until(
      () => rig.calls.recent(10).find((r) => r.status === 200 && r.usage?.outputTokens === 4),
      20_000,
      "the gateway's record of the Gemini chat",
    );
    expect(record.usage?.inputTokens).toBe(11);
  });

  it("lists Gemini image models, checks one and renders an image through POST /images", async () => {
    const { rig, child, fake, provider } = await start();
    const banana = `${provider}/gemini-nano-banana-3`;

    // Rei reads the gateway's image models and saves its choice and defaults.
    const settings = await child.client.call("PUT", "/api/settings/images", {
      body: { imageModel: banana, defaults: { aspectRatio: "16:9", resolution: "2K" } },
    });
    expect(settings.status).toBe(200);
    expect(settings.body.imageModel).toBe(banana);
    expect(settings.body.models).toContainEqual(
      expect.objectContaining({ id: banana, provider, providerName: "Gemini", edits: true }),
    );

    // Check image, from Rei's admin route through the gateway.
    const check = await child.client.post(`/api/providers/${provider}/image-check`, { model: "gemini-nano-banana-3" });
    expect(check.status).toBe(200);
    expect(check.body).toMatchObject({ ok: true, mimeType: "image/png", image: PNG.toString("base64") });

    // POST /images on the gateway as Rei, with a reference image and options Gemini lacks.
    const rendered = await fetch(`${rig.base}/images`, {
      method: "POST",
      headers: { authorization: `Bearer ${rig.standin}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: banana,
        prompt: "a transparent sticker of a fox",
        references: [{ type: "image/png", base64: PNG.toString("base64") }],
        options: { aspectRatio: "16:9", resolution: "2K", background: "transparent", quality: "high" },
      }),
    });
    expect(rendered.status).toBe(200);
    const body = (await rendered.json()) as {
      image: string;
      mimeType: string;
      applied: Record<string, unknown>;
      notApplied: Array<{ option: string; reason: string }>;
      usage: { inputTokens: number; outputTokens: number };
    };
    expect(Buffer.from(body.image, "base64").equals(PNG)).toBe(true);
    expect(body.mimeType).toBe("image/png");
    expect(body.usage).toMatchObject({ inputTokens: 14, outputTokens: 1290 + 627 });
    expect(body.notApplied).toContainEqual(expect.objectContaining({ option: "quality" }));

    const interactions = fake.seen.filter((s) => s.path === "/interactions");
    expect(interactions).toHaveLength(2);
    const last = interactions.at(-1)!;
    expect(last.headers["x-goog-api-key"]).toBe(KEY);
    expect(last.headers["api-revision"]).toBe("2026-05-20");
    expect(last.headers.authorization).toBeUndefined();
    expect(last.json).toMatchObject({
      model: "gemini-nano-banana-3",
      store: false,
      response_format: {
        type: "image",
        aspect_ratio: "16:9",
        image_size: "2K",
        mime_type: "image/png",
        background: "transparent",
      },
    });
    expect(((last.json?.input ?? []) as Array<{ type: string }>).map((part) => part.type)).toEqual(["text", "image"]);

    // The gateway logged it as Rei's call, with the model and the usage Gemini reported.
    const record = await until(
      () =>
        rig.calls
          .recent(10)
          .find((r) => r.provider === provider && r.model === "gemini-nano-banana-3" && r.usage?.outputTokens === 1917),
      10_000,
      "the gateway's record of the image call",
    );
    expect(record.usage?.inputTokens).toBe(14);
  });
});
