// End to end: real Rei control plane + real gateway + fake loopback upstream covering multi-turn audio injection,
// prompt-cache prefix stability, trace base64 redaction, non-audio model fallback, Chat Completions audio, and video_read.
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { CSRF_HEADER, SESSION_COOKIE } from "@rei/protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { Handler, Recorded } from "../../apps/gateway/test/fake-upstream.ts";
import { type Rig, startRig } from "../../apps/gateway/test/rig.ts";
import { type Child, setUpAccount, startChild } from "../../apps/server/test/helpers/child.ts";
import { until } from "../../apps/server/test/helpers/client.ts";

const execFileAsync = promisify(execFile);
const OPENAI = "https://api.openai.com/v1";

function createWavBytes(seconds: number, sampleRate = 16_000): Uint8Array<ArrayBuffer> {
  const samples = Math.floor(sampleRate * seconds);
  const bytes = new Uint8Array(44 + samples * 2);
  const view = new DataView(bytes.buffer);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) bytes[offset + i] = text.charCodeAt(i);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + samples * 2, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, samples * 2, true);
  return bytes;
}

function responsesFunctionCallSse(callId: string, itemId: string, name: string, args: unknown): string {
  const item = {
    id: itemId,
    type: "function_call",
    status: "in_progress",
    call_id: callId,
    name,
    arguments: "",
  };
  const doneItem = { ...item, status: "completed", arguments: JSON.stringify(args) };
  const completed = {
    id: `resp_${callId}`,
    object: "response",
    status: "completed",
    output: [doneItem],
    usage: { input_tokens: 40, output_tokens: 15, total_tokens: 55 },
  };
  return [
    `data: ${JSON.stringify({ type: "response.created", response: { id: completed.id } })}\n\n`,
    `data: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item })}\n\n`,
    `data: ${JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 0, delta: JSON.stringify(args) })}\n\n`,
    `data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: doneItem })}\n\n`,
    `data: ${JSON.stringify({ type: "response.completed", response: completed })}\n\n`,
  ].join("");
}

function chatCompletionsTextSse(text: string): string {
  const c1 = {
    id: "chatcmpl_1",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
  };
  const c2 = {
    id: "chatcmpl_1",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
  };
  return `data: ${JSON.stringify(c1)}\n\ndata: ${JSON.stringify(c2)}\n\ndata: [DONE]\n\n`;
}

let rig: Rig | undefined;
let child: Child | undefined;
let dir: string | undefined;

afterEach(async () => {
  await child?.stop().catch(() => {});
  await rig?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
  child = rig = dir = undefined;
});

async function start(handler: Handler) {
  let fakeUrl = "";
  rig = await startRig({
    handler,
    fetch: (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      return fetch(url.startsWith(OPENAI) ? fakeUrl + url.slice(OPENAI.length) : url, init);
    },
  });
  fakeUrl = rig.fake.url;
  dir = mkdtempSync(join(tmpdir(), "audio-video-e2e-"));
  writeFileSync(join(dir, "standin.txt"), rig.standin, { mode: 0o600 });
  child = await startChild(dir, {
    REI_MODEL_MODE: "gateway",
    GATEWAY_URL: rig.base,
    REI_ALLOW_FOLDER_FILES: "1",
  });
  await setUpAccount(child, dir);
  const agents = (await child.client.get("/api/agents")).body.agents as { id: string }[];
  const agentId = agents[0]!.id;
  await child.client.call("PATCH", `/api/agents/${agentId}`, {
    body: { model: "gpt-6.3-astra", capabilities: { sandbox: false } },
  });
  const saved = await child.client.post("/api/providers", {
    id: "openai",
    name: "OpenAI",
    kind: "openai",
    auth: "oauth",
    audioInput: ["gpt-6.3-astra"],
  });
  expect(saved.status).toBe(201);
  const session = (await child.client.post("/api/sessions", { agentId })).body.session as { id: string };
  return { rig, child, dir, agentId, session };
}

async function uploadAttachment(
  c: Child,
  sessionId: string,
  name: string,
  type: string,
  bytes: Uint8Array<ArrayBuffer>,
) {
  const form = new FormData();
  form.append("file", new File([bytes], name, { type }));
  const res = await c.client.fetcher(`/api/sessions/${sessionId}/attachments`, {
    method: "POST",
    headers: { [CSRF_HEADER]: "1", cookie: `${SESSION_COOKIE}=${c.client.cookie}` },
    body: form,
  });
  expect(res.status).toBe(200);
  return (
    (await res.json()) as {
      attachment: { id: string; name: string; mediaType: string; size: number; fileId: string; versionId: string };
    }
  ).attachment;
}

async function sendAndSettle(
  c: Child,
  sessionId: string,
  text: string,
  requestId: string,
  attachments: { fileId: string; versionId: string }[] = [],
) {
  const sent = await c.client.post(`/api/sessions/${sessionId}/messages`, {
    requestId,
    text,
    ...(attachments.length ? { files: attachments.map((a) => ({ fileId: a.fileId, versionId: a.versionId })) } : {}),
  });
  expect(sent.status).toBe(200);
  return until(
    async () => {
      const d = (await c.client.get(`/api/sessions/${sessionId}`)).body;
      const run = d.runs.find((r: { id: string }) => r.id === sent.body.runId);
      return run && !["queued", "running"].includes(run.status) ? { d, run } : undefined;
    },
    30_000,
    "the run to finish",
  );
}

function responsesInputAudioUrls(rec: Recorded): string[] {
  const input = (rec.json?.input ?? []) as {
    content?: { type?: string; audio_url?: string }[];
    output?: { type?: string; audio_url?: string }[];
  }[];
  const urls: string[] = [];
  for (const item of input) {
    for (const part of item.content ?? []) if (part.type === "input_audio" && part.audio_url) urls.push(part.audio_url);
    for (const part of item.output ?? []) if (part.type === "input_audio" && part.audio_url) urls.push(part.audio_url);
  }
  return urls;
}

describe("end to end: audio and video understanding in Rei chat", () => {
  it("injects deterministic input_audio across turns, preserves cache prefix, redacts trace blobs, and downgrades on non-audio models", async () => {
    const requests: Recorded[] = [];
    const { child, agentId, session } = await start((rec) => {
      if (rec.json?.model) requests.push(rec);
      const isChatCompletions = Array.isArray((rec.json as { messages?: unknown })?.messages);
      if (isChatCompletions) {
        return {
          kind: "status",
          status: 200,
          headers: { "content-type": "text/event-stream" },
          body: chatCompletionsTextSse("heard completions audio"),
        };
      }
      return { kind: "text", text: "heard responses audio" };
    });

    const wav = createWavBytes(1);
    const wavB64 = Buffer.from(wav).toString("base64");
    const att = await uploadAttachment(child, session.id, "clip.wav", "audio/wav", wav);

    // Turn 1: flagged Responses model receives inline input_audio.
    const t1 = await sendAndSettle(child, session.id, "Describe clip", "e2e-aud-1", [att]);
    expect(t1.run.status).toBe("completed");
    const turn1Req = requests.find((r) => r.json?.model === "gpt-6.3-astra" && responsesInputAudioUrls(r).length > 0)!;
    expect(turn1Req).toBeTruthy();
    expect(responsesInputAudioUrls(turn1Req)).toEqual([`data:audio/wav;base64,${wavB64}`]);

    // Turn 2: follow-up re-sends identical prefix and grows prefix_items monotonically.
    const t2 = await sendAndSettle(child, session.id, "Follow up", "e2e-aud-2");
    expect(t2.run.status).toBe("completed");
    const chatReqs = requests.filter((r) => r.json?.model === "gpt-6.3-astra" && responsesInputAudioUrls(r).length > 0);
    expect(chatReqs.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(chatReqs[1]!.json!.input![0])).toBe(JSON.stringify(chatReqs[0]!.json!.input![0]));

    const trace = (await child.client.get(`/api/sessions/${session.id}/trace`)).body as {
      runs: {
        steps: {
          id: string;
          model?: string;
          startedAt: number;
          prefix?: { matched: number | null; items: number };
        }[];
      }[];
    };
    const astraSteps = trace.runs
      .flatMap((r) => r.steps)
      .filter((s) => s.model === "gpt-6.3-astra" && (s.prefix?.items ?? 0) > 0)
      .sort((a, b) => a.startedAt - b.startedAt);
    expect(astraSteps.length).toBeGreaterThanOrEqual(2);
    expect(astraSteps[1]!.prefix?.matched).toBeGreaterThanOrEqual(2);

    // Stored raw payload in trace redacts raw base64 audio.
    const stepDetail = (await child.client.get(`/api/steps/${astraSteps[0]!.id}`)).body;
    const rawText = JSON.stringify(stepDetail);
    expect(rawText).toContain("omitted-base64;sha256=");
    expect(rawText).not.toContain(wavB64);

    // Turn 3: switch to a non-audio model mid-chat -> omits input_audio cleanly without error.
    await child.client.call("PATCH", `/api/agents/${agentId}`, { body: { model: "gpt-6.1-sol" } });
    const t3 = await sendAndSettle(child, session.id, "Summarize", "e2e-aud-3");
    expect(t3.run.status).toBe("completed");
    const nonAudioReq = requests.filter((r) => r.json?.model === "gpt-6.1-sol" && Array.isArray(r.json?.input)).at(-1)!;
    expect(responsesInputAudioUrls(nonAudioReq)).toEqual([]);

    // Turn 4: switch to a flagged Chat Completions custom provider -> emits { type: "input_audio", input_audio: { data, format: "wav" } }.
    const customSaved = await child.client.post("/api/providers", {
      id: "gemini-fake",
      name: "Fake Gemini",
      kind: "openai-compatible",
      baseUrl: rig!.fake.url,
      apiKey: rig!.fake.state.access,
      api: "chat",
      models: ["gemini-flash-test"],
      audioInput: ["gemini-flash-test"],
    });
    expect(customSaved.status).toBe(201);
    await child.client.call("PATCH", `/api/agents/${agentId}`, { body: { model: "gemini-fake/gemini-flash-test" } });
    const t4 = await sendAndSettle(child, session.id, "Now via chat completions", "e2e-aud-4");
    expect(t4.run.status).toBe("completed");
    const ccReq = requests.find((r) => r.json?.model === "gemini-flash-test")!;
    const ccUser = (ccReq.json as { messages: { role: string; content: unknown }[] }).messages.find(
      (m) =>
        m.role === "user" &&
        Array.isArray(m.content) &&
        m.content.some((p: { type?: string }) => p.type === "input_audio"),
    )!;
    expect(ccUser).toBeTruthy();
    const audioPart = (ccUser.content as { type: string; input_audio?: { data: string; format: string } }[]).find(
      (p) => p.type === "input_audio",
    )!;
    expect(audioPart.input_audio).toEqual({ data: wavB64, format: "wav" });
  });

  it("handles video attachment + video_read metadata and frames+audio read with Sandbox disabled", async () => {
    try {
      await execFileAsync("ffmpeg", ["-version"]);
    } catch {
      return;
    }
    const videoDir = mkdtempSync(join(tmpdir(), "rei-e2e-vid-"));
    const sample = join(videoDir, "demo.mp4");
    try {
      await execFileAsync("ffmpeg", [
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=green:s=320x240:d=2:r=10",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:sample_rate=16000:duration=2",
        "-c:v",
        "mpeg4",
        "-c:a",
        "aac",
        "-y",
        sample,
      ]);

      let attachmentId = "";
      let phase = 0;
      const requests: Recorded[] = [];
      const { child, session } = await start((rec) => {
        if (rec.json?.model !== "gpt-6.3-astra") return { kind: "text", text: "Video test" };
        requests.push(rec);
        phase++;
        if (phase === 1) {
          return {
            kind: "status",
            status: 200,
            headers: { "content-type": "text/event-stream" },
            body: responsesFunctionCallSse("call_vr_1", "fc_vr_1", "video_read", {
              attachmentId,
              action: "metadata",
            }),
          };
        }
        if (phase === 2) {
          return {
            kind: "status",
            status: 200,
            headers: { "content-type": "text/event-stream" },
            body: responsesFunctionCallSse("call_vr_2", "fc_vr_2", "video_read", {
              attachmentId,
              action: "read",
              startSeconds: 0.2,
              endSeconds: 1.5,
              modalities: ["frames", "audio"],
              frames: { fps: 1, maxFrames: 4 },
            }),
          };
        }
        return { kind: "text", text: "Green frame and 440Hz tone confirmed." };
      });

      const att = await uploadAttachment(child, session.id, "demo.mp4", "video/mp4", readFileSync(sample));
      attachmentId = att.id;

      const settled = await sendAndSettle(child, session.id, "What is in this video?", "e2e-vid-1", [att]);
      expect(settled.run.status).toBe("completed");
      const finalReq = requests.at(-1)!;
      const outputs = (finalReq.json!.input as { type?: string; call_id?: string; output?: unknown }[]).filter(
        (i) => i.type === "function_call_output",
      );
      expect(outputs.length).toBe(2);
      const readOutput = outputs[1]!.output as { type: string; audio_url?: string }[];
      expect(readOutput.some((p) => p.type === "input_image")).toBe(true);
      expect(
        readOutput.some((p) => p.type === "input_audio" && p.audio_url?.startsWith("data:audio/mpeg;base64,")),
      ).toBe(true);
    } finally {
      rmSync(videoDir, { recursive: true, force: true });
    }
  });
});
