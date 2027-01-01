import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { steers } from "../src/conversation/commands.ts";
import { tool } from "./helpers/approvals.ts";
import { until, ViewReader } from "./helpers/client.ts";
import { bash, type ExecServer, startExecServer } from "./helpers/exec.ts";
import { chat, childrenOf, detail, homeChat, settled } from "./helpers/sessions.ts";

let server: ExecServer | undefined;
afterEach(async () => {
  await server?.destroy();
  server = undefined;
});

const send = (s: ExecServer, id: string, text: string, extra: Record<string, unknown> = {}) =>
  s.client.post(`/api/sessions/${id}/messages`, { requestId: crypto.randomUUID(), text, ...extra });
/** A message whose reply is one slow tool round gated by a file so the steer always lands before it ends. */
function gatedSlow(s: ExecServer) {
  const go = join(s.dir, `go-${crypto.randomUUID()}`);
  return {
    prompt: `${bash(`while [ ! -f "${go}" ]; do sleep 0.05; done; echo slept`)} check the build`,
    release: () => writeFileSync(go, ""),
  };
}
const setWhenBusy = (s: ExecServer, whenBusy: "steer" | "queue") =>
  s.client.call("PUT", "/api/settings/behavior", { body: { chat: { whenBusy } } });
/** Waits until the session's first run has a tool call going. */
const toolRunning = (s: ExecServer, id: string) =>
  until(
    async () => {
      const d = await detail(s, id);
      return d.runs[0]?.status === "running" && s.host.plane.store.latestModelStep(d.runs[0].id) ? d : undefined;
    },
    10_000,
    "the tool round to start",
  );

describe("steering a running reply", () => {
  it("defaults to steer: the message joins the running reply after its tool round and gets the answer", async () => {
    server = await startExecServer();
    const s = server;
    expect((await s.client.get("/api/settings/behavior")).body.settings.chat).toEqual({ whenBusy: "steer" });
    const id = await chat(s);
    const sse = new ViewReader(await s.sse(`/api/sessions/${id}/stream`));
    const slow = gatedSlow(s);
    const first = await send(s, id, slow.prompt);
    try {
      await toolRunning(s, id);
      const steer = await send(s, id, "use pnpm instead [len=900]");
      const steerItem = `u:${steer.body.runId}`;
      // Waiting for the tool round to end: labeled as a steer.
      const waiting = await sse.waitForView((v) => v.items.some((i) => i.id === steerItem && i.status === "pending"));
      expect(waiting.items.find((i) => i.id === steerItem)?.steer).toBe(true);
      slow.release();
      // Placed: what the model writes now streams under the steer, and the first message's reply is not streaming.
      const placed = await sse.waitForView(
        (v) =>
          v.live.runId === steer.body.runId &&
          v.items.some((i) => i.runId === steer.body.runId && i.role === "assistant" && i.text.length > 0),
      );
      expect(
        placed.items.some((i) => i.runId === first.body.runId && i.role === "assistant" && i.status === "streaming"),
      ).toBe(false);
      expect(placed.runs.find((r) => r.id === first.body.runId)?.status).toBe("running");

      const d = await settled(s, id, 2);
      expect(d.runs.map((r) => r.status)).toEqual(["completed", "completed"]);
      // One answer, under the steer; the first message's tool-only part shows nothing of its own.
      expect(d.messages.map((m) => [m.role, m.runId])).toEqual([
        ["user", first.body.runId],
        ["user", steer.body.runId],
        ["assistant", steer.body.runId],
      ]);
      expect(d.messages[0]?.steer).toBeUndefined();
      expect(d.messages[1]?.steer).toBe(true);
      expect(d.messages.at(-1)?.text).toContain("Echo: use pnpm instead");
      expect(d.messages.at(-1)?.status).toBe("complete");
      expect(d.session.status).toBe("idle");
      await sse.close();
    } finally {
      slow.release();
    }
  });

  it("does not mark normal messages sent while idle as steering under the default setting", async () => {
    server = await startExecServer();
    const s = server;
    expect((await s.client.get("/api/settings/behavior")).body.settings.chat).toEqual({ whenBusy: "steer" });
    const id = await chat(s);
    await send(s, id, "first normal message");
    await settled(s, id, 1);
    await send(s, id, "second normal message");
    const d = await settled(s, id, 2);
    expect(d.messages.some((m) => m.steer)).toBe(false);
  });

  it("queues instead when the setting says queue, and a per-message whenBusy overrides the setting", async () => {
    server = await startExecServer();
    const s = server;
    expect((await setWhenBusy(s, "queue")).status).toBe(200);
    const id = await chat(s);
    const slow1 = gatedSlow(s);
    const first = await send(s, id, slow1.prompt);
    let queued: Awaited<ReturnType<typeof send>>;
    try {
      await toolRunning(s, id);
      queued = await send(s, id, "then run the tests");
    } finally {
      slow1.release();
    }
    const d = await settled(s, id, 2);
    expect(d.messages.map((m) => [m.role, m.runId])).toEqual([
      ["user", first.body.runId],
      ["assistant", first.body.runId],
      ["user", queued.body.runId],
      ["assistant", queued.body.runId],
    ]);
    expect(d.messages[1]?.text).toContain("slept");
    expect(d.messages.some((m) => m.steer)).toBe(false);

    // The setting queues; this one message steers.
    const slow2 = gatedSlow(s);
    const second = await send(s, id, slow2.prompt);
    let steer: Awaited<ReturnType<typeof send>>;
    try {
      await until(
        async () => {
          const run = (await detail(s, id)).runs.find((r) => r.id === second.body.runId);
          return run?.status === "running" && s.host.plane.store.latestModelStep(run.id);
        },
        10_000,
        "the second tool round",
      );
      steer = await send(s, id, "stop, wrong branch", { whenBusy: "steer" });
    } finally {
      slow2.release();
    }
    const after = await settled(s, id, 4);
    const tail = after.messages.slice(-3).map((m) => [m.role, m.runId]);
    expect(tail).toEqual([
      ["user", second.body.runId],
      ["user", steer.body.runId],
      ["assistant", steer.body.runId],
    ]);
  });

  it("queues a message sent with whenBusy queue although the setting steers", async () => {
    server = await startExecServer();
    const s = server;
    const id = await chat(s);
    const slow = gatedSlow(s);
    const first = await send(s, id, slow.prompt);
    let queued: Awaited<ReturnType<typeof send>>;
    try {
      await toolRunning(s, id);
      queued = await send(s, id, "afterwards, summarize", { whenBusy: "queue" });
    } finally {
      slow.release();
    }
    const d = await settled(s, id, 2);
    expect(d.messages.map((m) => [m.role, m.runId])).toEqual([
      ["user", first.body.runId],
      ["assistant", first.body.runId],
      ["user", queued.body.runId],
      ["assistant", queued.body.runId],
    ]);
  });

  it("steers a busy child through message_session even when user messages default to queue", async () => {
    server = await startExecServer();
    const s = server;
    expect((await setWhenBusy(s, "queue")).status).toBe(200);
    const parent = homeChat(s);
    const { adapter, store } = s.host.plane;
    const slow = gatedSlow(s);
    await adapter.startSession({ caller: store.sessions.getSessionRow(parent)!, callId: "start", brief: slow.prompt });
    const [child] = await childrenOf(s, parent);
    let before: Awaited<ReturnType<typeof toolRunning>>;
    try {
      before = await toolRunning(s, child!.id);
      await send(s, parent, tool("message_session", { session_id: child!.id, text: "change course" }));
      // Wait for the steer run to be admitted on the child before releasing the tool round.
      await until(
        async () => ((await detail(s, child!.id)).runs.length >= 2 ? true : undefined),
        10_000,
        "child steer to be admitted",
      );
    } finally {
      slow.release();
    }

    const d = await settled(s, child!.id, 2);
    expect(d.messages.map((m) => [m.role, m.runId])).toEqual([
      ["user", before.runs[0]!.id],
      ["user", d.runs[1]!.id],
      ["assistant", d.runs[1]!.id],
    ]);
    expect(d.messages[1]).toMatchObject({ steer: true, from: { sessionId: parent }, text: "change course" });
    expect(d.messages[2]?.text).toContain("Echo: change course");
  });

  it("reports only the answer to the newest accepted worker update after two steers", async () => {
    server = await startExecServer();
    const s = server;
    const home = homeChat(s);
    const { adapter, store } = s.host.plane;
    const caller = store.sessions.getSessionRow(home)!;
    const slow = gatedSlow(s);
    await adapter.startSession({ caller, callId: "draft", brief: slow.prompt });
    const [child] = await childrenOf(s, home);
    try {
      await toolRunning(s, child!.id);
      await adapter.messageSession({ caller, callId: "length", sessionId: child!.id, text: "Make it shorter" });
      await adapter.messageSession({ caller, callId: "units", sessionId: child!.id, text: "Use metric units" });
    } finally {
      slow.release();
    }
    const worker = await settled(s, child!.id, 3);
    expect(worker.messages.filter((m) => m.steer)).toHaveLength(2);
    const reply = worker.messages.filter((m) => m.role === "assistant").at(-1);
    const main = await settled(s, home);
    const reports = main.messages.filter((m) => m.report);
    expect(reports).toHaveLength(1);
    expect(reports[0]?.report).toMatchObject({
      resultId: reply?.id,
      summary: expect.stringContaining("Use metric units"),
    });
    expect(main.messages.filter((m) => m.role === "assistant" && !m.internal)).toHaveLength(1);
  });

  it("withdraws a waiting steer on Stop, like a queued message", async () => {
    server = await startExecServer();
    const s = server;
    const id = await chat(s);
    await send(s, id, `${bash("sleep 30; echo slept")} slow`);
    await toolRunning(s, id);
    const steer = await send(s, id, "change course");
    expect((await s.client.post(`/api/sessions/${id}/cancel`)).status).toBe(200);
    const d = await settled(s, id, 2);
    expect(d.runs.map((r) => r.status)).toEqual(["cancelled", "cancelled"]);
    const item = d.messages.find((m) => m.id === `u:${steer.body.runId}`);
    expect(item?.status).toBe("aborted");
    expect(d.messages.filter((m) => m.role === "assistant" && m.runId === steer.body.runId)).toHaveLength(0);
  });

  it("refuses an unknown whenBusy value in the settings", async () => {
    server = await startExecServer();
    const s = server;
    const res = await s.client.call("PUT", "/api/settings/behavior", { body: { chat: { whenBusy: "interrupt" } } });
    expect(res.status).toBe(400);
  });

  it("promotes a queued message to steer during a running reply and is idempotent", async () => {
    server = await startExecServer();
    const s = server;
    const id = await chat(s);
    const sse = new ViewReader(await s.sse(`/api/sessions/${id}/stream`));
    const slow = gatedSlow(s);
    const first = await send(s, id, slow.prompt);
    try {
      await toolRunning(s, id);
      const queued = await send(s, id, "switch to pnpm [len=900]", { whenBusy: "queue" });
      const queuedItem = `u:${queued.body.runId}`;
      const waiting = await sse.waitForView((v) => v.items.some((i) => i.id === queuedItem && i.status === "pending"));
      expect(waiting.items.find((i) => i.id === queuedItem)?.steer).toBeUndefined();

      const promoted = await s.client.post(`/api/sessions/${id}/steer`, { messageId: queuedItem });
      expect(promoted.status).toBe(200);
      expect(promoted.body).toEqual({ ok: true });

      const steering = await sse.waitForView((v) =>
        v.items.some((i) => i.id === queuedItem && i.status === "pending" && i.steer === true),
      );
      expect(steering.items.find((i) => i.id === queuedItem)?.steer).toBe(true);

      // Calling again while already steering is idempotent.
      const again = await s.client.post(`/api/sessions/${id}/steer`, { messageId: queuedItem });
      expect(again.status).toBe(200);
      expect(again.body).toEqual({ ok: true });

      slow.release();
      const d = await settled(s, id, 2);
      expect(d.runs.map((r) => r.status)).toEqual(["completed", "completed"]);
      expect(d.messages.map((m) => [m.role, m.runId])).toEqual([
        ["user", first.body.runId],
        ["user", queued.body.runId],
        ["assistant", queued.body.runId],
      ]);
      expect(d.messages.find((m) => m.id === queuedItem)?.steer).toBe(true);
      expect(d.messages.at(-1)?.text).toContain("Echo: switch to pnpm");
      await sse.close();
    } finally {
      slow.release();
    }
  });

  it("promotes the second of two queued messages while keeping the first queued", async () => {
    server = await startExecServer();
    const s = server;
    const id = await chat(s);
    const sse = new ViewReader(await s.sse(`/api/sessions/${id}/stream`));
    const slow = gatedSlow(s);
    const first = await send(s, id, slow.prompt);
    try {
      await toolRunning(s, id);
      const q1 = await send(s, id, "first follow-up", { whenBusy: "queue" });
      const q2 = await send(s, id, "urgent steer", { whenBusy: "queue" });
      const q1Item = `u:${q1.body.runId}`;
      const q2Item = `u:${q2.body.runId}`;
      await sse.waitForView(
        (v) =>
          v.items.some((i) => i.id === q1Item && i.status === "pending") &&
          v.items.some((i) => i.id === q2Item && i.status === "pending"),
      );

      const res = await s.client.post(`/api/sessions/${id}/steer`, { messageId: q2Item });
      expect(res.status).toBe(200);
      const updated = await sse.waitForView((v) => v.items.some((i) => i.id === q2Item && i.steer === true));
      expect(updated.items.find((i) => i.id === q1Item)?.steer).toBeUndefined();

      slow.release();
      const d = await settled(s, id, 3);
      expect(d.messages.map((m) => [m.role, m.runId])).toEqual([
        ["user", first.body.runId],
        ["user", q2.body.runId],
        ["assistant", q2.body.runId],
        ["user", q1.body.runId],
        ["assistant", q1.body.runId],
      ]);
      expect(d.messages.find((m) => m.id === q2Item)?.steer).toBe(true);
      expect(d.messages.find((m) => m.id === q1Item)?.steer).toBeUndefined();
      await sse.close();
    } finally {
      slow.release();
    }
  });

  it("refuses steering messages that are not queued, not steerable, or missing", async () => {
    server = await startExecServer();
    const s = server;
    const id = await chat(s);
    const done = await send(s, id, "hello");
    await settled(s, id, 1);

    const notQueued = await s.client.post(`/api/sessions/${id}/steer`, { messageId: `u:${done.body.runId}` });
    expect(notQueued.status).toBe(409);
    expect(notQueued.body.error.code).toBe("not_queued");

    const assistantMsg = await s.client.post(`/api/sessions/${id}/steer`, { messageId: `a:${done.body.runId}` });
    expect(assistantMsg.status).toBe(409);
    expect(assistantMsg.body.error.code).toBe("not_steerable");

    const missingMsg = await s.client.post(`/api/sessions/${id}/steer`, { messageId: "u:missing" });
    expect(missingMsg.status).toBe(404);
    expect(missingMsg.body.error.code).toBe("not_found");

    const missingSession = await s.client.post("/api/sessions/ses_missing/steer", { messageId: "u:missing" });
    expect(missingSession.status).toBe(404);
    expect(missingSession.body.error.code).toBe("not_found");

    const parent = homeChat(s);
    const { adapter, store } = s.host.plane;
    const slow = gatedSlow(s);
    await adapter.startSession({ caller: store.sessions.getSessionRow(parent)!, callId: "start", brief: slow.prompt });
    const [child] = await childrenOf(s, parent);
    try {
      await toolRunning(s, child!.id);
      const childQueued = await send(s, child!.id, "follow-up on child", { whenBusy: "queue" });
      const childItem = `u:${childQueued.body.runId}`;
      const refused = await s.client.post(`/api/sessions/${child!.id}/steer`, { messageId: childItem });
      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe("not_steerable");
    } finally {
      slow.release();
    }
  });
});

describe("who can steer", () => {
  it("is only your own typed message in one of your chats", () => {
    const own = { role: "user" as const, whenBusy: "steer" as const };
    for (const origin of ["home", "user", "fork", "import"]) expect(steers(own, origin)).toBe(true);
    for (const origin of ["spawned", "trigger"]) expect(steers(own, origin)).toBe(false);
    expect(steers({ ...own, whenBusy: "queue" }, "user")).toBe(false);
    expect(steers({ role: "user" }, "user")).toBe(false);
    // Unrelated background input queues.
    expect(steers({ ...own, role: "report" }, "home")).toBe(false);
    expect(steers({ ...own, role: "trigger" }, "home")).toBe(false);
    expect(steers({ ...own, from: { sessionId: "ses_1", title: "Worker" } }, "user")).toBe(false);
    expect(steers({ ...own, assignedBy: "ses_parent" }, "user")).toBe(false);
  });

  it("lets a parent explicitly steer its spawned session", () => {
    const parent = "ses_parent";
    const message = { role: "user" as const, from: { sessionId: parent, title: "Parent" }, assignedBy: parent };
    expect(steers({ ...message, whenBusy: "steer" }, "spawned", parent)).toBe(true);
    expect(steers(message, "spawned", parent)).toBe(false);
    expect(steers({ ...message, whenBusy: "steer" }, "spawned", "ses_other")).toBe(false);
  });
});
