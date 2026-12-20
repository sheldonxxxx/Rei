// The image_generate tool (docs/images.md): provider-neutral, with options, image and edit models from Settings, one
// gateway call per image, and counters per model.
import type { ImageModel, ImageSettings } from "@rei/protocol";
import { describe, expect, it } from "vitest";
import { initializeDatabase } from "../src/db/schema.ts";
import { resolveImageModel } from "../src/images/settings.ts";
import { imageFileName, imageOptions } from "../src/images/tools.ts";
import { readConfig } from "../src/node/config.ts";
import { openSqliteDb } from "../src/node/sqlite-db.ts";
import { approve, askApproval, pending, setProfile, tool } from "./helpers/approvals.ts";
import { STANDIN, startSignedIn } from "./helpers/server.ts";
import { chat, detail, say, settled } from "./helpers/sessions.ts";
import { toolResults } from "./helpers/web.ts";

const name = "image_generate";
const base = { REI_MODEL_MODE: "faux" };
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+WZs8AAAAASUVORK5CYII=",
  "base64",
);
const CODEX: ImageModel = {
  id: "codex/gpt-image-2",
  provider: "codex",
  providerName: "OpenAI",
  model: "gpt-image-2",
  edits: true,
};
const BANANA: ImageModel = {
  id: "gem/gemini-nano-banana-3",
  provider: "gem",
  providerName: "Gemini",
  model: "gemini-nano-banana-3",
  edits: true,
};

interface ImageCall {
  model: string;
  prompt: string;
  references: { type: string; base64: string }[];
  options: Record<string, string>;
}

/** A gateway with GET /image/models and POST /images; `answer` decides each image call. */
function fakeGateway(
  models: ImageModel[] = [CODEX],
  answer: (call: ImageCall) => Response = (call) =>
    Response.json({
      image: png.toString("base64"),
      mimeType: "image/png",
      applied: call.options,
      notApplied:
        call.model.startsWith("gem/") && call.options.quality
          ? [{ option: "quality", reason: "Gemini has no quality setting." }]
          : [],
      usage: call.model.startsWith("gem/") ? { inputTokens: 14, outputTokens: 1917 } : null,
    }),
) {
  const calls: ImageCall[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    expect(req.headers.get("authorization")).toBe(`Bearer ${STANDIN}`);
    const path = new URL(req.url).pathname;
    if (path === "/image/models") return Response.json({ models });
    expect(path).toBe("/images");
    const call = (await req.json()) as ImageCall;
    calls.push(call);
    return answer(call);
  };
  return { calls, fetchImpl };
}

it("uses the image route whenever a gateway is configured", () => {
  expect(readConfig(base).imageGateway).toBeUndefined();
  expect(readConfig({ ...base, GATEWAY_URL: "http://gateway:8780" }).imageGateway).toBe("http://gateway:8780");
});

it("names a saved image from its given name, else the prompt's first words", () => {
  expect(imageFileName("Hong Kong Night!", "ignored", "png")).toBe("hong-kong-night.png");
  expect(imageFileName(undefined, "A night view of Victoria Harbour, neon on the water", "jpg")).toBe(
    "a-night-view-of-victoria-harbour.jpg",
  );
  expect(imageFileName("香港夜景", "", "png")).toBe("香港夜景.png");
  expect(imageFileName("  ", "!!!", "webp")).toBe("image.webp");
  expect(imageFileName("../../etc/passwd", "", "png")).toBe("etc-passwd.png");
});

describe("options and model choice", () => {
  it("lays arguments over the defaults; transparent means PNG and refuses an explicit JPEG", () => {
    expect(imageOptions({ prompt: "x" }, {})).toEqual({});
    expect(imageOptions({ prompt: "x", quality: "high" }, { aspectRatio: "16:9", resolution: "2K" })).toEqual({
      aspectRatio: "16:9",
      resolution: "2K",
      quality: "high",
    });
    expect(imageOptions({ prompt: "x", background: "transparent" }, {})).toEqual({
      background: "transparent",
      format: "png",
    });
    // A JPEG default gives way to the transparent background the agent asked for.
    expect(imageOptions({ prompt: "x", background: "transparent" }, { format: "jpeg" })).toEqual({
      background: "transparent",
      format: "png",
    });
    expect(() => imageOptions({ prompt: "x", background: "transparent", format: "jpeg" }, {})).toThrow(
      "A transparent background needs PNG or WebP.",
    );
  });

  it("uses the image model without references and the edit model with them, never Codex silently", () => {
    const none = { imageModel: null, editModel: null, defaults: {} };
    expect(resolveImageModel(none, false, [CODEX, BANANA])).toEqual(CODEX);
    expect(resolveImageModel(none, false, [BANANA])).toBeNull();
    const gemini = { ...none, imageModel: BANANA.id };
    expect(resolveImageModel(gemini, false, [CODEX, BANANA])).toEqual(BANANA);
    expect(resolveImageModel(gemini, true, [CODEX, BANANA])).toEqual(BANANA);
    expect(resolveImageModel({ ...gemini, editModel: CODEX.id }, true, [CODEX, BANANA])).toEqual(CODEX);
    // A saved model that no longer exists is not set up, and nothing stands in for it.
    expect(resolveImageModel(gemini, false, [CODEX])).toBeNull();
    expect(resolveImageModel({ ...none, editModel: BANANA.id }, true, [CODEX])).toBeNull();
    expect(resolveImageModel(gemini, true, [CODEX, { ...BANANA, edits: false }])).toBeNull();
  });
});

it("publishes generations and edits automatically in Standard and asks in Strict, naming the provider", async () => {
  const off = await startSignedIn();
  try {
    const id = await chat(off);
    await say(off, id, "Hello");
    await settled(off, id);
    expect(off.host.plane.catalog.get(name)).toBeUndefined();
  } finally {
    await off.destroy();
  }

  const { calls, fetchImpl } = fakeGateway();
  const s = await startSignedIn({ imageGateway: "http://gateway", fetchImpl });
  try {
    const id = await chat(s);
    await say(s, id, tool(name, { prompt: "Draw a red circle" }));
    const generated = await settled(s, id);
    expect(generated.session.profile).toBe("standard");
    const source = generated.messages.find((m) => m.role === "assistant" && m.attachments?.length)?.attachments?.[0];
    expect(source).toMatchObject({ name: "draw-a-red-circle.png", mediaType: "image/png" });
    expect(source?.fileId).toBeTruthy();
    const editId = await chat(s);
    await say(
      s,
      editId,
      tool(name, {
        prompt: "Change the circle to blue",
        references: [{ type: "library", fileId: source?.fileId, versionId: source?.versionId }],
      }),
    );
    const done = await settled(s, editId);
    expect(done.messages.some((m) => m.role === "assistant" && m.attachments?.length === 1)).toBe(true);
    expect(await pending(s)).toEqual([]);
    expect(calls).toEqual([
      { model: "codex/gpt-image-2", prompt: "Draw a red circle", references: [], options: {} },
      {
        model: "codex/gpt-image-2",
        prompt: "Change the circle to blue",
        references: [{ type: "image/png", base64: png.toString("base64") }],
        options: {},
      },
    ]);
    const strictId = await chat(s);
    await setProfile(s, strictId, "strict");
    const approval = await askApproval(s, strictId, tool(name, { prompt: "Draw a green circle" }));
    expect(approval[0]).toMatchObject({
      tool: name,
      destination: "chatgpt.com",
      summary: "Generate an image with OpenAI",
    });
    expect(calls).toHaveLength(2);
    await approve(s, strictId, { length: "once" });
    expect((await detail(s, strictId)).messages.some((m) => m.role === "assistant" && m.attachments?.length)).toBe(
      true,
    );
  } finally {
    await s.destroy();
  }
});

it("follows the image settings: Gemini models, defaults, notApplied, count and the approval host", async () => {
  const { calls, fetchImpl } = fakeGateway([CODEX, BANANA]);
  const s = await startSignedIn({ imageGateway: "http://gateway", fetchImpl });
  try {
    const initial = (await s.client.get("/api/settings/images")).body as ImageSettings;
    expect(initial).toEqual({ imageModel: null, editModel: null, defaults: {}, models: [CODEX, BANANA] });
    const bad = await s.client.call("PUT", "/api/settings/images", { body: { imageModel: "no slash" } });
    expect(bad.status).toBe(400);
    const saved = await s.client.call("PUT", "/api/settings/images", {
      body: {
        imageModel: BANANA.id,
        defaults: { aspectRatio: "16:9", resolution: "2K" },
      },
    });
    expect((saved.body as ImageSettings).defaults).toEqual({ aspectRatio: "16:9", resolution: "2K" });
    // Quality and count are not saved defaults: they are asked per call.
    const quality = await s.client.call("PUT", "/api/settings/images", { body: { defaults: { quality: "high" } } });
    expect(quality.status).toBe(400);

    const id = await chat(s);
    await say(
      s,
      id,
      tool(name, { prompt: "A fox sticker", name: "fox", background: "transparent", quality: "high", count: 2 }),
    );
    const done = await settled(s, id);
    const files = done.messages.find((m) => m.role === "assistant" && m.attachments?.length)?.attachments ?? [];
    expect(files).toHaveLength(2);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({
      model: BANANA.id,
      prompt: "A fox sticker",
      references: [],
      options: { aspectRatio: "16:9", resolution: "2K", background: "transparent", format: "png", quality: "high" },
    });
    const result = JSON.parse(toolResults(s, id).at(-1)!.text) as {
      files: { id: string }[];
      model: string;
      notApplied: { option: string; reason: string }[];
    };
    expect(result.model).toBe(BANANA.id);
    expect(result.files).toHaveLength(2);
    expect(result.notApplied).toEqual([{ option: "quality", reason: "Gemini has no quality setting." }]);
    // Each image has its own replay key: index 0 keeps the key a single image always had.
    const keys = s.host.plane.store.db
      .all<{ publish_key: string }>(
        "SELECT publish_key FROM library_versions WHERE publish_key IS NOT NULL ORDER BY publish_key",
      )
      .map((row) => row.publish_key.replace(/^[^:]+:[^:]+:/, ""));
    expect(keys).toEqual(["image", "image:1"]);

    const refused = await chat(s);
    await say(s, refused, tool(name, { prompt: "A fox", background: "transparent", format: "jpeg" }));
    await settled(s, refused);
    expect(toolResults(s, refused).at(-1)).toEqual({
      text: "A transparent background needs PNG or WebP.",
      isError: true,
    });
    expect(calls).toHaveLength(2);

    const strictId = await chat(s);
    await setProfile(s, strictId, "strict");
    const approval = await askApproval(s, strictId, tool(name, { prompt: "A cat", count: 2 }));
    expect(approval[0]).toMatchObject({
      destination: "generativelanguage.googleapis.com",
      summary: "Generate 2 images with Gemini",
    });

    const { body } = await s.client.get("/api/usage?period=30d");
    expect(body.images.byModel).toEqual([
      {
        model: BANANA.id,
        requests: 2,
        succeeded: 2,
        failed: 0,
        averageMs: expect.any(Number),
        inputTokens: 28,
        outputTokens: 3834,
      },
    ]);
  } finally {
    await s.destroy();
  }
});

it("says when the image model is not set up", async () => {
  const { calls, fetchImpl } = fakeGateway([CODEX]);
  const s = await startSignedIn({ imageGateway: "http://gateway", fetchImpl });
  try {
    await s.client.call("PUT", "/api/settings/images", { body: { imageModel: BANANA.id } });
    const id = await chat(s);
    await say(s, id, tool(name, { prompt: "A fox" }));
    await settled(s, id);
    expect(toolResults(s, id).at(-1)).toEqual({
      text: "The image model is not set up. Choose one in Settings → Providers → Images.",
      isError: true,
    });
    expect(calls).toEqual([]);
  } finally {
    await s.destroy();
  }
});

it("counts image requests in Usage per model, with failures by reason, and never stores prompts", async () => {
  let failure: { code: string; status: number } | null = null;
  const { fetchImpl } = fakeGateway([CODEX], (call) =>
    failure
      ? Response.json({ error: { code: failure.code, message: "refused" } }, { status: failure.status })
      : Response.json({
          image: png.toString("base64"),
          mimeType: "image/png",
          applied: call.options,
          notApplied: [],
          usage: null,
        }),
  );
  const s = await startSignedIn({ imageGateway: "http://gateway", fetchImpl });
  try {
    const id = await chat(s);
    await say(s, id, tool(name, { prompt: "Draw a secret-prompt circle" }));
    await settled(s, id);
    for (const next of [
      { code: "codex_image_failed", status: 429 },
      { code: "image_blocked", status: 422 },
      { code: "image_sign_in_required", status: 401 },
    ]) {
      failure = next;
      const failedId = await chat(s);
      await say(s, failedId, tool(name, { prompt: "Draw another circle" }));
      await settled(s, failedId);
    }
    const { body } = await s.client.get("/api/usage?period=30d");
    expect(body.images).toMatchObject({
      requests: 4,
      succeeded: 1,
      failed: 3,
      generated: 4,
      edited: 0,
      failures: [
        { reason: "rate_limited", calls: 1 },
        { reason: "sign_in_required", calls: 1 },
        { reason: "blocked", calls: 1 },
      ],
      byModel: [{ model: "codex/gpt-image-2", requests: 4, succeeded: 1, failed: 3, inputTokens: 0, outputTokens: 0 }],
    });
    expect(JSON.stringify(body)).not.toContain("secret-prompt");
  } finally {
    await s.destroy();
  }
});

describe("upgrading a database from codex-images", () => {
  it("renames the connector everywhere and gives old counters the Codex model", () => {
    const db = openSqliteDb(":memory:");
    initializeDatabase(db);
    db.exec("DROP TABLE image_usage");
    // A database from a release before numbered schema steps has no step table.
    db.exec("DROP TABLE schema_migrations");
    db.exec(`CREATE TABLE image_usage (
        day TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('generate', 'edit')),
        outcome TEXT NOT NULL CHECK (outcome IN ('succeeded', 'failed')),
        reason TEXT NOT NULL DEFAULT '',
        calls INTEGER NOT NULL DEFAULT 0,
        total_ms INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day, kind, outcome, reason)
      ) WITHOUT ROWID`);
    db.run("INSERT INTO image_usage VALUES ('2026-12-01', 'generate', 'succeeded', '', 3, 900)");
    db.run(
      `INSERT INTO approvals (id, session_id, session_title, agent_id, tool, args_json, args_hash, connector, operation,
        action_class, destination, summary, args_preview, taint, lengths, status, created_at, expires_at)
       VALUES ('ap1', 's', 't', 'a', 'image_generate', '{}', 'h', 'codex-images', 'generate', 'send', 'chatgpt.com',
        'Generate an image with Codex', '{}', '[]', '["once"]', 'approved', 1, 2)`,
    );
    db.run(
      `INSERT INTO grants (id, connector, operation, destination, length, approval_id, created_at)
       VALUES ('g1', 'codex-images', 'generate', 'chatgpt.com', 'session', 'ap1', 1)`,
    );
    db.run(
      `INSERT INTO agents (id, name, avatar, instructions, created_at, allowed_connector_ids)
       VALUES ('a1', 'A', 'a', '', 1, '["web","codex-images"]')`,
    );
    db.run("INSERT INTO connector_settings (connector_id, holds_private) VALUES ('codex-images', 0)");

    expect(initializeDatabase(db)).toBe(false);
    expect(initializeDatabase(db)).toBe(false); // idempotent

    expect(db.get<{ connector: string }>("SELECT connector FROM approvals WHERE id = 'ap1'")).toEqual({
      connector: "images",
    });
    expect(db.get<{ connector: string }>("SELECT connector FROM grants WHERE id = 'g1'")).toEqual({
      connector: "images",
    });
    expect(
      db.get<{ allowed_connector_ids: string }>("SELECT allowed_connector_ids FROM agents WHERE id = 'a1'"),
    ).toEqual({ allowed_connector_ids: '["web","images"]' });
    expect(
      db.all("SELECT connector_id, holds_private FROM connector_settings WHERE connector_id LIKE '%images'"),
    ).toEqual([{ connector_id: "images", holds_private: 0 }]);
    expect(db.all("SELECT * FROM image_usage")).toEqual([
      {
        day: "2026-12-01",
        model: "codex/gpt-image-2",
        kind: "generate",
        outcome: "succeeded",
        reason: "",
        calls: 3,
        total_ms: 900,
        input_tokens: 0,
        output_tokens: 0,
      },
    ]);
    expect(db.get("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'image_usage_before_models'")).toEqual({
      n: 0,
    });
  });
});
