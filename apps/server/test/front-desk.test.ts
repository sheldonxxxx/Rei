import { afterEach, describe, expect, it } from "vitest";
import { TakeoverStore } from "../src/store/takeovers.ts";
import { until } from "./helpers/client.ts";
import { startExecServer } from "./helpers/exec.ts";
import { startSignedIn, type TestServer } from "./helpers/server.ts";
import { childrenOf, detail, homeChat, say, settled, stepPayloads } from "./helpers/sessions.ts";

let server: (TestServer & { totpSecret: string }) | undefined;
afterEach(async () => {
  await server?.destroy();
  server = undefined;
});

const s = () => server!;
const store = () => s().host.plane.store;

/** Sends `text` in home and resolves with the worker it starts. */
async function startWorker(home: string, text: string, body?: Record<string, unknown>): Promise<string> {
  const before = new Set((await childrenOf(s(), home)).map((c) => c.id));
  if (body) {
    const sent = await s().client.post(`/api/sessions/${home}/messages`, {
      requestId: crypto.randomUUID(),
      text,
      ...body,
    });
    expect(sent.body).toMatchObject({ runId: expect.any(String) });
  } else await say(s(), home, text);
  return await until(
    async () => (await childrenOf(s(), home)).find((c) => !before.has(c.id))?.id,
    10_000,
    "the worker",
  );
}

async function upload(session: string, name: string, contents: string) {
  const form = new FormData();
  form.append("file", new File([contents], name, { type: "text/plain" }));
  const response = await s().client.fetcher(`/api/sessions/${session}/attachments`, {
    method: "POST",
    body: form,
    headers: { cookie: `rei_session=${s().client.cookie}`, "x-rei": "1" },
  });
  expect(response.status).toBe(200);
  return (await response.json()).attachment;
}

describe("the front desk's briefs", () => {
  it("passes the files on the user's message to a worker using the same agent", async () => {
    // A sandbox to stage files in: home stages them for its own message, the worker for its brief.
    server = await startExecServer();
    const home = homeChat(s());
    const file = await upload(home, "notes.txt", "the secret word is marmalade");
    const worker = await startWorker(home, '[tool: start_session {"brief":"Summarize the attached notes"}]', {
      files: [
        (() => {
          const row = s().host.plane.adapter.attachments!.row(file.id)!;
          return { fileId: row.file_id, versionId: row.version_id };
        })(),
      ],
    });
    const w = await settled(s(), worker);
    expect(w.messages[0]).toMatchObject({ role: "user", text: "Summarize the attached notes" });
    const sent = (await detail(s(), home)).messages.find((m) => m.role === "user")!.attachments!;
    expect(w.messages[0]!.attachments?.map((a) => a.id)).toEqual(sent.map((a) => a.id));
    // The worker's model got the file, staged for it as for the user's own message.
    expect(stepPayloads(s(), worker)[0]).toContain("notes.txt");
  });

  it("passes the skills picked on the user's message to the worker", async () => {
    server = await startSignedIn();
    const home = homeChat(s());
    const { skill } = s().host.plane.skills.save({
      files: [
        {
          path: "SKILL.md",
          encoding: "text",
          content:
            "---\nname: trip-planner\ndescription: Plans trips. Use it when asked.\n---\n\nPlan in three days.\n",
        },
      ],
      author: "user",
      note: "test",
      log: false,
    });
    const worker = await startWorker(home, '[tool: start_session {"brief":"Plan the trip"}]', {
      selectedSkills: [{ id: skill.id, version: skill.version }],
    });
    const w = await settled(s(), worker);
    expect(w.messages[0]!.selectedSkills).toEqual([{ id: skill.id, version: skill.version, name: "trip-planner" }]);
    expect(stepPayloads(s(), worker)[0]).toContain("Plan in three days.");
  });

  it('gives the worker the latest messages of home with context "recent"', async () => {
    server = await startSignedIn();
    const home = homeChat(s());
    await say(s(), home, "The code word for the trip is kiwi.");
    await settled(s(), home, 1);
    const worker = await startWorker(
      home,
      '[tool: start_session {"brief":"Plan the trip with the code word","context":"recent"}]',
    );
    const w = await settled(s(), worker);
    const brief = w.messages[0]!.text;
    expect(brief.startsWith("Plan the trip with the code word\n\n")).toBe(true);
    expect(brief).toMatch(/\[\d{4}-\d{2}-\d{2} [A-Z][a-z]{2} \d{2}:\d{2}\] User: The code word for the trip is kiwi\./);
    expect(brief).toContain("recent-messages");
    // Without it the brief is only what the front desk wrote.
    const plain = await startWorker(home, '[tool: start_session {"brief":"Another task"}]');
    expect((await settled(s(), plain)).messages[0]!.text).toBe("Another task");
  });
});

describe("a worker that needs you", () => {
  it("shows its takeover request in home too, without a model run there", async () => {
    server = await startSignedIn();
    const home = homeChat(s());
    const worker = await startWorker(home, "[spawn: check the booking page]");
    await settled(s(), worker);
    const runsBefore = (await detail(s(), home)).runs.length;
    const takeovers = new TakeoverStore(store());
    const { takeover } = takeovers.create({
      session: store().sessions.getSessionRow(worker)!,
      requestedBy: "agent",
      reason: "Sign in to the booking site",
      url: null,
      title: null,
      runId: null,
      ttlMs: 60_000,
    });
    const h = await detail(s(), home);
    expect(h.messages.filter((m) => m.role === "takeover").map((m) => m.takeover?.id)).toEqual([takeover.id]);
    expect(h.runs).toHaveLength(runsBefore);
    expect((await detail(s(), worker)).session.status).toBe("waiting_for_user");
  });
});

describe("files in the home chat", () => {
  it("reads a text file inline without a sandbox, so the message is not refused", async () => {
    server = await startSignedIn(); // no sandbox
    const home = homeChat(s());
    const file = await upload(home, "notes.txt", "the secret word is marmalade");
    const row = s().host.plane.adapter.attachments!.row(file.id)!;
    const sent = await s().client.post(`/api/sessions/${home}/messages`, {
      requestId: crypto.randomUUID(),
      text: "what does the note say?",
      files: [{ fileId: row.file_id, versionId: row.version_id }],
    });
    const d = await settled(s(), home, (await detail(s(), home)).runs.length);
    expect(d.runs.find((r) => r.id === sent.body.runId)?.status).toBe("completed");
    expect(stepPayloads(s(), home).at(-1)).toContain("the secret word is marmalade");
  });

  it("names a file it cannot open, such as a worker's, instead of failing", async () => {
    server = await startSignedIn();
    const home = homeChat(s());
    const input = await s().host.plane.adapter.attachments!.modelInput(
      {
        id: "run_x",
        sessionId: home,
        attachments: [{ id: "att_elsewhere", name: "report.pdf", mediaType: "application/pdf", size: 1234 }],
      },
      "Session report",
    );
    expect(input).toContain('Attached file "report.pdf" (1234 bytes, application/pdf). The home chat cannot open it');
  });

  it("handles an image over 20 MiB without failing the home chat message", async () => {
    server = await startSignedIn();
    const home = homeChat(s());
    const oversized = 21 * 1024 * 1024;
    const attachments = s().host.plane.adapter.attachments!;
    const origAccessible = attachments.accessible.bind(attachments);
    attachments.accessible = (id, sessionId) =>
      id === "att_big_img"
        ? {
            id: "att_big_img",
            session_id: home,
            file_id: "fil_big_img",
            version_id: "ver_big_img",
            object_id: "obj_big_img",
            name: "huge.png",
            media_type: "image/png",
            size: oversized,
            created_at: Date.now(),
          }
        : origAccessible(id, sessionId);
    const input = await attachments.modelInput(
      {
        id: "run_big",
        sessionId: home,
        attachments: [{ id: "att_big_img", name: "huge.png", mediaType: "image/png", size: oversized }],
      },
      "Inspect this image",
    );
    expect(input).toContain('Attached file "huge.png"');
    expect(input).toContain("The home chat cannot open it");
  });
});
