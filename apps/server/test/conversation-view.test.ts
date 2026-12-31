import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { EntryRecord, LiveState } from "@earendil-works/pi-durable";
import type { SessionEvent } from "@rei/protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { RunRow } from "../src/conversation/runs.ts";
import { DEFAULT_WINDOW } from "../src/conversation/view.ts";
import { buildView, liveOf, type OverlayRow } from "../src/conversation/view-model.ts";
import { viewSseResponse } from "../src/http/sse.ts";
import type { SurfacesState } from "../src/surfaces/model.ts";
import { tool } from "./helpers/approvals.ts";
import { SseReader, until, ViewReader } from "./helpers/client.ts";
import { startSignedIn, type TestServer } from "./helpers/server.ts";
import { chat, detail, say, settled } from "./helpers/sessions.ts";

let server: (TestServer & { totpSecret: string }) | undefined;
afterEach(async () => {
  await server?.destroy();
  server = undefined;
});

describe("the Conversation View over HTTP", () => {
  it("keeps the request and completed reply together when the window starts on an internal system entry", async () => {
    server = await startSignedIn();
    const id = await chat(server);
    const { store, adapter } = server.host.plane;
    const tree = await adapter.trees.open(store.sessions.getSessionRow(id)!.tree_id);
    const conv = tree.session(id)!.conv;
    const requestText = "Check the report for consistency.";
    const replyText = "The report is consistent.";

    await conv.commit(async (tx) => {
      await tx.appendEntry(conv.id, {
        kind: "rei.input",
        data: { runId: "run-audit", role: "user", text: requestText, at: 1 },
      });
      for (let index = 0; index < DEFAULT_WINDOW + 6; index++) {
        await tx.appendEntry(conv.id, { kind: "pi.system", data: { index } });
      }
      await tx.appendEntry(conv.id, {
        kind: "pi.assistant",
        model: [
          {
            role: "assistant",
            content: [{ type: "text", text: replyText }],
            api: "import",
            provider: "import",
            model: "test",
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "stop",
            timestamp: 2,
          },
        ],
      });
    }, BACKGROUND_CONTEXT);

    const result = await server.client.get(`/api/sessions/${id}`);
    expect(result.status).toBe(200);
    expect(result.body.messages.map((message: { role: string; text: string }) => [message.role, message.text])).toEqual(
      [
        ["user", requestText],
        ["assistant", replyText],
      ],
    );
  });

  it("keeps a memory card with its source turn when the latest window moves past it", async () => {
    server = await startSignedIn();
    const id = await chat(server);
    const views = server.host.plane.adapter.views;
    await say(server, id, tool("memory_add", { text: "Prefers aisle seats" }));
    const saved = await settled(server, id);
    expect(saved.messages.map((m) => m.role)).toEqual(["user", "assistant", "memory"]);
    const chip = saved.messages[2]!;

    await say(server, id, "Hello [len=8]");
    await settled(server, id, 2);
    const newest = await views.view(id, { limit: 2 });
    expect(newest.before).not.toBeNull();
    expect(newest.items.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(newest.overlays).toEqual([]);

    const older = await server.client.get(`/api/sessions/${id}/transcript?before=${newest.before}`);
    expect(older.status).toBe(200);
    expect(older.body.items.map((m: { id: string }) => m.id)).toEqual(saved.messages.map((m) => m.id));
    expect(older.body.items.at(-1)).toEqual(chip);
  });

  it("streams the reply finish time and preserves it in history", async () => {
    server = await startSignedIn();
    const id = await chat(server);
    const path = `/api/sessions/${id}/stream`;
    const stream = new ViewReader(new SseReader(await server.client.raw("GET", path), path));
    try {
      await say(server, id, "Hello");
      const view = await stream.waitForView(
        (v) => v.items.some((item) => item.role === "assistant" && item.finishedAt !== undefined),
        5_000,
        "a reply with its finish time",
      );
      const reply = view.items.find((item) => item.role === "assistant")!;
      expect(reply.status).toBe("complete");
      expect(reply.finishedAt).toEqual(expect.any(Number));
      const history = await detail(server, id);
      expect(history.messages.find((item) => item.id === reply.id)?.finishedAt).toBe(reply.finishedAt);
      expect(history.messages.find((item) => item.role === "user")?.finishedAt).toBeUndefined();

      const fork = await server.client.post(`/api/sessions/${id}/fork`, { messageId: reply.id });
      expect(fork.status).toBe(200);
      const copied = await detail(server, fork.body.session.id);
      expect(copied.messages.find((item) => item.role === "assistant")?.finishedAt).toBe(reply.finishedAt);
    } finally {
      await stream.sse.close();
    }
  });

  it("resending a requestId returns the same run and starts no second one", async () => {
    server = await startSignedIn();
    const id = await chat(server);
    const first = await say(server, id, "Hello", "req-same");
    const again = await say(server, id, "Hello", "req-same");
    expect(first.status).toBe(200);
    expect(again.status).toBe(200);
    expect(again.body.runId).toBe(first.body.runId);
    const d = await settled(server, id);
    expect(d.runs).toHaveLength(1);
    expect(d.messages.filter((m) => m.role === "user")).toHaveLength(1);
  });

  it("pages older items through /transcript once a chat is past one window", async () => {
    server = await startSignedIn();
    const id = await chat(server);
    // The stream stays open throughout: its window slides past 100 entries from incremental reads.
    const stream = new ViewReader(
      new SseReader(await server.client.raw("GET", `/api/sessions/${id}/stream`), `/api/sessions/${id}/stream`),
    );
    for (let i = 0; i < 55; i++) {
      await say(server, id, `m${i} [len=8]`);
      // The newest window holds only the runs it shows, so wait for this message's reply rather than a run count.
      await until(async () => {
        const v = await detail(server!, id);
        const last = v.messages.at(-1);
        return last?.role === "assistant" && last.status === "complete" && v.messages.at(-2)?.text === `m${i} [len=8]`
          ? true
          : undefined;
      });
    }
    const d = (await server.client.get(`/api/sessions/${id}`)).body;
    expect(d.messages.length).toBeLessThanOrEqual(100);
    // The stream's window is the one a fresh read gives.
    const streamed = await stream.waitForView(
      (v) => v.items.map((m) => m.id).join() === d.messages.map((m: { id: string }) => m.id).join(),
      5_000,
      "the streamed window to match a fresh read",
    );
    expect(streamed.before).toBe(d.before);
    await stream.sse.close();
    expect(d.before).not.toBeNull();
    const seen = [...d.messages];
    let before: string | null = d.before;
    while (before !== null) {
      const page = await server.client.get(
        `/api/sessions/${id}/transcript?before=${encodeURIComponent(before)}&limit=20`,
      );
      expect(page.status).toBe(200);
      seen.unshift(...page.body.items);
      before = page.body.before;
    }
    const users = seen.filter((m: { role: string }) => m.role === "user").map((m: { text: string }) => m.text);
    expect(users).toEqual(Array.from({ length: 55 }, (_, i) => `m${i} [len=8]`));
    expect(new Set(seen.map((m: { id: string }) => m.id)).size).toBe(seen.length);
    expect((await server.client.get(`/api/sessions/${id}/transcript`)).status).toBe(400);
  }, 60_000);

  it("shows a failed run with Continue, and continuing answers it", async () => {
    server = await startSignedIn();
    const id = await chat(server);
    await say(server, id, "break please [error-once]");
    const failed = await until(async () => {
      const v = (await server!.client.get(`/api/sessions/${id}`)).body;
      return v.live?.runFailure ? v : undefined;
    });
    expect(failed.runs[0].status).toBe("failed");
    expect(failed.live.runFailure).toMatchObject({ canContinue: true });
    const res = await server.client.post(`/api/sessions/${id}/continue`, {});
    expect(res.status).toBe(200);
    expect(typeof res.body.runId).toBe("string");
    const d = await settled(server, id, 2);
    expect(d.runs.map((r) => r.status)).toEqual(["failed", "completed"]);
    // The failed run's trace says it was continued, so a client does not present the failure as the outcome.
    const traced = (await server.client.get(`/api/sessions/${id}/trace`)).body.runs;
    expect(traced.map((t: { run: { status: string }; continued?: true }) => [t.run.status, t.continued])).toEqual([
      ["completed", undefined],
      ["failed", true],
    ]);
    const reply = d.messages.find((m) => m.role === "assistant");
    expect(reply?.text).toMatch(/^Echo: break please/);
    expect((await server.client.get(`/api/sessions/${id}`)).body.live.runFailure).toBeUndefined();

    // A tool in Continue records the new run id, while the reply still belongs to the original input.
    const continueRunId = res.body.runId;
    server.host.plane.memory.lines.add(
      { doc: "profile", text: "Prefers aisle seats" },
      { by: "agent", sessionId: id, chip: { sessionId: id, runId: continueRunId } },
    );
    await say(server, id, "Next question");
    const next = await settled(server, id, 3);
    expect(next.messages.map((m) => m.role)).toEqual(["user", "assistant", "memory", "user", "assistant"]);
    expect(next.messages[1]?.id).toBe(reply?.id);
    expect(next.messages[2]?.runId).toBe(continueRunId);
  });

  it("a queued message withdrawn by Stop stays in the chat as cancelled, with no reply", async () => {
    server = await startSignedIn();
    const id = await chat(server);
    await say(server, id, "long one [len=20000]");
    await until(async () => ((await detail(server!, id)).runs[0]?.status === "running" ? true : undefined));
    await say(server, id, "queued behind it");
    expect((await server.client.post(`/api/sessions/${id}/cancel`, {})).status).toBe(200);
    const d = await settled(server, id, 2);
    expect(d.runs.map((r) => r.status)).toEqual(["cancelled", "cancelled"]);
    const queued = d.messages.find((m) => m.role === "user" && m.text === "queued behind it");
    expect(queued).toMatchObject({ status: "aborted" });
    expect(queued?.editable).toBeUndefined();
    expect(d.messages.filter((m) => m.role === "assistant" && m.runId === queued!.runId)).toHaveLength(0);
  });
});

describe("the view model", () => {
  it("maps the retry backoff's scheduled time when present and leaves legacy records without it", () => {
    const run = { id: "r1", status: "running", entry_id: null, created_at: 1 } as unknown as RunRow;
    const runs = new Map([["r1", run]]);
    const current = liveOf(
      {
        run: { taskId: "t1", inputs: [], turns: 1 },
        generation: { attempt: 2, retry: { from: 1_000, at: 9_000, error: "busy" } },
      } as unknown as LiveState,
      runs,
    );
    expect(current.generation?.retry).toEqual({ attempt: 2, error: "busy", at: 9_000, from: 1_000 });
    const legacy = liveOf(
      {
        run: { taskId: "t1", inputs: [], turns: 1 },
        generation: { attempt: 2, retry: { at: 9_000, error: "busy" } },
      } as unknown as LiveState,
      runs,
    );
    expect(legacy.generation?.retry).toEqual({ attempt: 2, error: "busy", at: 9_000 });
    expect(legacy.generation?.retry).not.toHaveProperty("from");
  });

  it("keeps each update a reply wrote before a tool call, apart from the answer after it", () => {
    const assistant = (id: number, text: string, stopReason: "toolUse" | "stop") =>
      ({
        id,
        conversationId: "c",
        kind: "pi.assistant",
        model: [{ role: "assistant", content: [{ type: "text", text }], stopReason, timestamp: id, durationMs: 10 }],
      }) as unknown as EntryRecord;
    const entries = [
      {
        id: 1,
        conversationId: "c",
        kind: "rei.input",
        data: { runId: "run_a", role: "user", text: "Explain it", at: 1 },
      },
      assistant(2, "The first half.", "toolUse"),
      assistant(3, "", "toolUse"),
      assistant(4, "The second half.", "toolUse"),
      assistant(5, "The answer.", "stop"),
    ] as unknown as EntryRecord[];
    const view = buildView({
      sessionId: "ses_1",
      origin: "user",
      entries,
      before: undefined,
      live: undefined,
      inbox: undefined,
      runs: new Map(),
      order: [],
      queued: new Map(),
      files: new Map(),
      overlays: [],
      newest: true,
    });
    expect(view.items.map((i) => [i.role, i.text])).toEqual([
      ["user", "Explain it"],
      ["assistant", "The first half.\n\nThe second half.\n\nThe answer."],
    ]);
    // Each update is a part of its own, so clients give it its own bubble.
    expect(view.items[1]!.parts).toEqual([
      { type: "text", text: "The first half.", at: 2 },
      { type: "text", text: "The second half.", at: 4 },
      { type: "text", text: "The answer.", at: 5 },
    ]);
    expect(view.items[1]).toMatchObject({ createdAt: 2, finishedAt: 15 });
  });

  it("puts a surface between the prose written before it and the answer after it", () => {
    const assistant = (id: number, text: string, stopReason: "toolUse" | "stop") =>
      ({
        id,
        conversationId: "c",
        kind: "pi.assistant",
        model: [{ role: "assistant", content: [{ type: "text", text }], stopReason, timestamp: id }],
      }) as unknown as EntryRecord;
    const entries = [
      {
        id: 1,
        conversationId: "c",
        kind: "rei.input",
        data: { runId: "run_a", role: "user", text: "Show it", at: 1 },
      },
      assistant(2, "Here is the table:", "toolUse"),
      assistant(3, "It scores well.", "stop"),
    ] as unknown as EntryRecord[];
    const surface = {
      surfaceId: "srf_1",
      sessionId: "ses_1",
      runId: "run_a",
      title: "Scores",
      catalogId: "rei/catalog/1",
      createdAt: 3,
      updatedAt: 3,
      revision: 1,
      components: [],
      dataModel: {},
      fallback: "Scores fallback",
      base: null,
      revisions: [],
      actions: [],
    } as unknown as SurfacesState["surfaces"][string];
    const view = buildView({
      sessionId: "ses_1",
      origin: "user",
      entries,
      before: undefined,
      live: undefined,
      inbox: undefined,
      runs: new Map(),
      order: [],
      queued: new Map(),
      files: new Map(),
      overlays: [],
      surfaces: { surfaces: { srf_1: surface }, order: ["srf_1"], failures: [], byCall: {}, byRequest: {} },
      newest: true,
    });
    const reply = view.items.find((i) => i.role === "assistant")!;
    expect(reply.text).toBe("Here is the table:\n\nIt scores well.");
    expect(reply.parts?.map((p) => p.type)).toEqual(["text", "surface", "text"]);
    expect(reply.parts?.map((p) => (p.type === "text" ? p.text : p.surface.title))).toEqual([
      "Here is the table:",
      "Scores",
      "It scores well.",
    ]);
  });

  it("shows Pi's compaction and reset entries as their own items", () => {
    const entries = [
      { id: 1, conversationId: "c", kind: "pi.compaction", data: { summary: "x" } },
      { id: 2, conversationId: "c", kind: "pi.reset", data: {} },
    ] as unknown as EntryRecord[];
    const view = buildView({
      sessionId: "ses_1",
      origin: "user",
      entries,
      before: undefined,
      live: undefined,
      inbox: undefined,
      runs: new Map(),
      order: [],
      queued: new Map(),
      files: new Map(),
      overlays: [],
      newest: true,
    });
    expect(view.items.map((i) => [i.id, i.role])).toEqual([
      ["e:1", "compaction"],
      ["e:2", "reset"],
    ]);
  });

  it("drops decided run-less resumesTool approvals while keeping pending and run-anchored ones", () => {
    const approvalOverlay = (id: string, runId: string | null, over: Record<string, unknown>): OverlayRow => ({
      id,
      session_id: "ses_1",
      kind: "approval",
      ref_id: `ap_${id}`,
      run_id: runId,
      task_id: null,
      entry_id: null,
      text: `Approval ${id}`,
      created_at: 10,
      json: JSON.stringify({
        id: `ap_${id}`,
        number: 1,
        sessionId: "ses_child",
        sessionTitle: "Worker",
        agentId: "ag_1",
        tool: "browser_open",
        connector: "browser",
        operation: "open",
        actionClass: "read_external",
        destination: null,
        summary: "Open page",
        argsPreview: "{}",
        taint: [],
        lengths: ["once"],
        resumesTool: true,
        createdAt: 10,
        expiresAt: 100,
        decidedAt: null,
        ...over,
      }),
    });
    const entries = [
      { id: 1, conversationId: "c", kind: "rei.input", data: { runId: "run_a", role: "user", text: "Go", at: 1 } },
      {
        id: 2,
        conversationId: "c",
        kind: "pi.assistant",
        model: [{ role: "assistant", content: [{ type: "text", text: "Done." }], stopReason: "stop", timestamp: 2 }],
      },
    ] as unknown as EntryRecord[];
    const runs = new Map([
      [
        "run_a",
        {
          id: "run_a",
          status: "completed",
          kind: "user",
          entry_id: "1",
          created_at: 1,
          started_at: 1,
        } as unknown as RunRow,
      ],
    ]);
    const viewWith = (overlays: OverlayRow[]) =>
      buildView({
        sessionId: "ses_1",
        origin: "user",
        entries,
        before: undefined,
        live: undefined,
        inbox: undefined,
        runs,
        order: [],
        queued: new Map(),
        files: new Map(),
        overlays,
        newest: true,
      });

    expect(
      viewWith([approvalOverlay("p", null, { status: "pending" })]).items.map((i) => [i.role, i.approval?.id]),
    ).toEqual([
      ["user", undefined],
      ["assistant", undefined],
      ["approval", "ap_p"],
    ]);

    expect(
      viewWith([
        approvalOverlay("ran", null, { status: "approved", execution: "ran", decidedAt: 20 }),
        approvalOverlay("denied", null, { status: "denied", decidedAt: 21 }),
        approvalOverlay("legacy", "run_a", { status: "approved", execution: "ran", decidedAt: 20 }),
      ]).items.map((i) => i.role),
    ).toEqual(["user", "assistant"]);

    expect(
      viewWith([
        approvalOverlay("own", "run_a", { sessionId: "ses_1", status: "approved", execution: "ran", decidedAt: 20 }),
      ]).items.map((i) => [i.role, i.approval?.id]),
    ).toEqual([
      ["user", undefined],
      ["assistant", undefined],
      ["approval", "ap_own"],
    ]);
  });

  it("keeps run-less grouped approvals while any member is pending and drops the group once all are decided", () => {
    const groupOverlay = (id: string, status: string): OverlayRow => ({
      id,
      session_id: "ses_1",
      kind: "approval",
      ref_id: `ap_${id}`,
      run_id: null,
      task_id: null,
      entry_id: null,
      text: `Approval ${id}`,
      created_at: 10,
      json: JSON.stringify({
        id: `ap_${id}`,
        number: 1,
        sessionId: "ses_child",
        sessionTitle: "Worker",
        agentId: "ag_1",
        tool: "demo_read",
        connector: "mcp",
        operation: "read",
        actionClass: "read_external",
        destination: null,
        summary: "Read item",
        argsPreview: "{}",
        taint: [],
        lengths: ["once"],
        groupId: "grp_1",
        status,
        createdAt: 10,
        expiresAt: 100,
        decidedAt: status === "pending" ? null : 20,
      }),
    });
    const viewWith = (overlays: OverlayRow[]) =>
      buildView({
        sessionId: "ses_1",
        origin: "user",
        entries: [],
        before: undefined,
        live: undefined,
        inbox: undefined,
        runs: new Map(),
        order: [],
        queued: new Map(),
        files: new Map(),
        overlays,
        newest: true,
      });

    expect(
      viewWith([groupOverlay("a", "approved"), groupOverlay("b", "pending")]).items.map((i) => i.approval?.id),
    ).toEqual(["ap_a", "ap_b"]);

    expect(viewWith([groupOverlay("a", "approved"), groupOverlay("b", "denied")]).items).toEqual([]);
  });
});

describe("the session stream", () => {
  it("replaces patches with resync_required when the client falls behind", async () => {
    let push: ((event: SessionEvent) => void) | undefined;
    const res = viewSseResponse({
      subscribe: async (send) => {
        push = send;
        return () => {};
      },
      pingMs: 60_000,
    });
    const reader = res.body!.getReader();
    await until(() => push);
    // Nothing reads while far more than a socket buffer's worth of patches is queued.
    for (let rev = 1; rev <= 2_500; rev++) push!({ type: "patch", epoch: "e", rev, ops: [] } as never);
    let text = "";
    const decoder = new TextDecoder();
    while (!text.includes("resync_required")) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value);
    }
    expect(text).toContain("event: resync_required");
    await reader.cancel();
  });
});
