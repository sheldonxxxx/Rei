// What a memory review does when the model cannot be reached: it waits and goes on by itself, and one that gives up
// neither stops the reviews after it nor lets old messages win over newer ones when it is retried.
import { afterEach, expect, it, vi } from "vitest";
import { type BackgroundJob, OUTAGE_DELAYS_MS, TaskFailure } from "../src/background/service.ts";
import { type FakeGateway, startFakeGateway } from "./helpers/fake-gateway.ts";
import { STANDIN, startSignedIn, type TestServer } from "./helpers/server.ts";
import { chat, say, settled } from "./helpers/sessions.ts";

let gateway: FakeGateway | undefined;
let server: TestServer | undefined;
afterEach(async () => {
  await server?.destroy();
  await gateway?.close();
  server = undefined;
  gateway = undefined;
});

const jobs = (s: TestServer) =>
  s.host.plane.store.db.all<BackgroundJob>("SELECT * FROM background_jobs ORDER BY rowid");
/** Runs what is due, and what that makes due, until nothing is running. */
async function work(s: TestServer, rounds = 4): Promise<void> {
  const { background } = s.host.plane;
  for (let i = 0; i < rounds; i++) {
    background.tick();
    await Promise.allSettled([...background.active.values()].map((a) => a.promise));
  }
}
const makeDue = (s: TestServer, id: string) =>
  s.host.plane.store.db.run("UPDATE background_jobs SET retry_at=0 WHERE id=? AND status='queued'", id);

it("waits longer after each outage, keeps the order meanwhile, and gives up after a day without holding later work", async () => {
  server = await startSignedIn();
  const { store, background } = server.host.plane;
  const id = await chat(server);
  const agentId = store.sessions.getSessionRow(id)!.agent_id;
  let down = true;
  const done: string[] = [];
  const gaveUp: string[] = [];
  background.register(
    "probe",
    async (job) => {
      if (down && job.dedupe === "first") throw new TaskFailure("MODEL_CALL_FAILED", "Not reachable.", true);
      done.push(job.dedupe);
      return { status: "succeeded" };
    },
    { onGiveUp: (job, diagnostic) => gaveUp.push(`${job.dedupe} ${diagnostic}`) },
  );
  store.tx(() => {
    for (const dedupe of ["first", "second"])
      background.enqueue({ kind: "probe", dedupe, sessionId: id, agentId, payload: {} });
  });
  const first = jobs(server)[0]!.id;
  for (const delay of OUTAGE_DELAYS_MS) {
    const before = store.clock.now();
    await work(server);
    const job = jobs(server)[0]!;
    expect(job).toMatchObject({ status: "queued", diagnostic: "MODEL_CALL_FAILED: Not reachable." });
    expect(job.retry_at - before).toBeGreaterThanOrEqual(delay);
    expect(job.retry_at - before).toBeLessThan(delay + 30_000);
    expect(done).toEqual([]);
    makeDue(server, first);
  }
  expect(gaveUp).toEqual([]);
  await work(server);
  expect(jobs(server).map((job) => job.status)).toEqual(["failed", "succeeded"]);
  expect(gaveUp).toEqual(["first MODEL_CALL_FAILED: Not reachable."]);
  expect(done).toEqual(["second"]);

  // Retry starts the waits again: one more failure does not end it.
  expect(background.retry(first)).toBe(true);
  await work(server);
  expect(jobs(server)[0]).toMatchObject({ status: "queued" });
  down = false;
  makeDue(server, first);
  await work(server);
  expect(jobs(server).map((job) => job.status)).toEqual(["succeeded", "succeeded"]);
});

it("counts a task's own failures apart from outages", async () => {
  server = await startSignedIn();
  const { store, background } = server.host.plane;
  const id = await chat(server);
  const agentId = store.sessions.getSessionRow(id)!.agent_id;
  const failures = [true, true, true, true, false, true, false, false];
  background.register("probe", async () => {
    throw new TaskFailure("X", undefined, failures.shift() ?? false);
  });
  store.tx(() => background.enqueue({ kind: "probe", dedupe: "one", sessionId: id, agentId, payload: {} }));
  const jobId = jobs(server)[0]!.id;
  const seen: string[] = [];
  for (let i = 0; i < 8; i++) {
    makeDue(server, jobId);
    await work(server, 1);
    seen.push(jobs(server)[0]!.status);
  }
  expect(seen).toEqual([...Array(7).fill("queued"), "failed"]);
});

/** What a review sends the model. */
interface ReviewInput {
  laterReviewed?: boolean;
  memory: { id: string; text: string; protected: boolean }[];
  corrections?: { was: string; now: string | null }[];
  sources: { sourceMessageId: string; text: string; corrected?: boolean }[];
}

/** One streamed answer that calls `name` with `args`. */
function toolCall(model: string, name: string, args: unknown): Response {
  const item = {
    type: "function_call",
    id: "fc-review",
    call_id: "call-review",
    name,
    arguments: JSON.stringify(args),
    status: "completed",
  };
  const base = { id: "response-review", object: "response", model, status: "in_progress", output: [] };
  const events = [
    { type: "response.created", response: base },
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
    { type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        ...base,
        status: "completed",
        output: [item],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  ];
  return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

it("a gateway outage delays a chat's reviews; a retried old review sees the later messages and leaves what they taught", async () => {
  gateway = await startFakeGateway({ bearer: STANDIN, behavior: () => ({ kind: "text", text: "Understood." }) });
  let down = true;
  const requests: { raw: string; data: ReviewInput }[] = [];
  let answer: (data: ReviewInput) => { name: string; args: unknown } = () => ({
    name: "finish_review",
    args: { outcome: "no_changes" },
  });
  const fetchImpl: typeof fetch = async (url, init) => {
    const raw = typeof init?.body === "string" ? init.body : "";
    if (!raw.includes('"finish_review"')) return fetch(url, init);
    if (down) throw new TypeError("fetch failed");
    const body = JSON.parse(raw);
    const text = body.input
      .flatMap((m: { content?: { text?: string }[] }) => (Array.isArray(m.content) ? m.content : []))
      .find((c: { text?: string }) => c.text?.startsWith('{"purpose":"memory.review"')).text;
    const data = JSON.parse(text) as ReviewInput;
    requests.push({ raw, data });
    const { name, args } = answer(data);
    return toolCall(body.model, name, args);
  };
  server = await startSignedIn({ gatewayUrl: gateway.url, fetchImpl });
  const { store, background, memory } = server.host.plane;
  // Watched as they are queued: a delivered notice keeps no text.
  const queued = vi.spyOn(store, "queueNotify");
  const notices = () => queued.mock.calls.map(([notice]) => notice).filter((n) => n.event === "system_problem");
  await server.client.call("PUT", "/api/settings/memory-extraction", { body: { enabled: true, everyNTurns: 2 } });
  const id = await chat(server);
  let turn = 0;
  const speak = async (text: string) => {
    await say(server!, id, text);
    await settled(server!, id, ++turn);
  };
  await speak("I live in Porto.");
  await speak("Porto is where I work too.");
  await work(server);
  const [first] = jobs(server);
  expect(first).toMatchObject({
    status: "queued",
    diagnostic: "MODEL_CALL_FAILED: The model gateway is not reachable.",
  });
  expect(first!.retry_at).toBeGreaterThan(store.clock.now() + 30_000);
  expect(notices()).toEqual([]);

  // It gives up: one notice, and the next window is reviewed.
  for (let i = 0; i < OUTAGE_DELAYS_MS.length; i++) {
    makeDue(server, first!.id);
    await work(server, 1);
  }
  expect(jobs(server)[0]!.status).toBe("failed");
  expect(notices()).toEqual([
    expect.objectContaining({
      title: "A memory review could not finish",
      body: expect.stringContaining("The model gateway is not reachable. Later reviews go on."),
    }),
  ]);
  down = false;
  answer = (data) => ({
    name: "update_memory",
    args: {
      changes: [
        { op: "add", doc: "profile", text: "Lives in Faro.", sourceMessageId: data.sources.at(-1)!.sourceMessageId },
      ],
    },
  });
  await speak("I moved to Faro last week.");
  await speak("Faro is home now.");
  await work(server);
  expect(jobs(server).map((job) => job.status)).toEqual(["failed", "succeeded"]);
  const texts = () => memory.lines.lines("profile", null).map((line) => line.text);
  expect(texts()).toEqual(["Lives in Faro."]);
  expect(requests[0]!.data.laterReviewed).toBeUndefined();

  // Retried by hand after that: the older window reads on to the later messages, and may not undo what they taught.
  requests.length = 0;
  answer = (data) =>
    requests.length === 1
      ? {
          name: "update_memory",
          args: {
            changes: [
              {
                op: "replace",
                doc: "profile",
                id: data.memory[0]!.id,
                text: "Lives in Porto.",
                sourceMessageId: data.sources[0]!.sourceMessageId,
              },
            ],
          },
        }
      : { name: "finish_review", args: { outcome: "no_changes" } };
  expect(background.retry(first!.id)).toBe(true);
  await work(server);
  expect(jobs(server).map((job) => job.status)).toEqual(["no_changes", "succeeded"]);
  expect(texts()).toEqual(["Lives in Faro."]);
  expect(requests).toHaveLength(2);
  expect(requests[0]!.data).toMatchObject({ laterReviewed: true, memory: [{ protected: true }] });
  expect(requests[0]!.data.sources.map((s) => s.text)).toEqual(["I live in Porto.", "Porto is where I work too."]);
  expect(requests[0]!.raw).toContain("I moved to Faro last week.");
  expect(requests[1]!.raw).toContain("NEWER_SOURCE");
  expect(
    store.db.get<{ reviewed_seq: number }>("SELECT reviewed_seq FROM memory_review_state WHERE session_id=?", id),
  ).toEqual({ reviewed_seq: 4 });
});

it("skips background memory review for Strict chats that read external content", async () => {
  gateway = await startFakeGateway({ bearer: STANDIN, behavior: () => ({ kind: "text", text: "Understood." }) });
  server = await startSignedIn({ gatewayUrl: gateway.url });
  const { store, background, memoryMaintenance } = server.host.plane;
  await server.client.call("PUT", "/api/settings/memory-extraction", { body: { enabled: true, everyNTurns: 2 } });
  const id = await chat(server);
  store.db.run("UPDATE sessions SET profile='strict' WHERE id=?", id);
  store.sessions.addTaint(id, ["external"]);
  await say(server, id, "First strict external message.");
  await settled(server, id, 1);
  await say(server, id, "Second strict external message.");
  await settled(server, id, 2);
  await work(server);
  expect(jobs(server)).toEqual([]);

  // A job queued while untainted skips without mutating memory if the chat turns strict + external before execution.
  // The turns stay below the cadence until the test lowers it, and nothing is awaited from there to the taint, so the
  // server's own tick cannot run the job first.
  memoryMaintenance.setEveryNTurns(100);
  const id2 = await chat(server);
  await say(server, id2, "Turn one.");
  await settled(server, id2, 1);
  await say(server, id2, "Turn two.");
  await settled(server, id2, 2);
  background.tick();
  expect(jobs(server)).toEqual([]);
  memoryMaintenance.setEveryNTurns(2);
  expect(jobs(server)).toHaveLength(1);
  store.db.run("UPDATE sessions SET profile='strict' WHERE id=?", id2);
  store.sessions.addTaint(id2, ["external"]);
  await work(server);
  expect(jobs(server)[0]).toMatchObject({ status: "no_changes", attempt: 1 });
  expect(JSON.parse(jobs(server)[0]!.result!)).toMatchObject({ skipped: "requires_approval" });
  expect(store.db.all("SELECT id FROM memory_changes")).toEqual([]);
});

it("tells a review what the user changed by hand since, and has nothing to ask when that came after everything", async () => {
  gateway = await startFakeGateway({ bearer: STANDIN, behavior: () => ({ kind: "text", text: "Understood." }) });
  const requests: ReviewInput[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const raw = typeof init?.body === "string" ? init.body : "";
    if (!raw.includes('"finish_review"')) return fetch(url, init);
    const body = JSON.parse(raw);
    const text = body.input
      .flatMap((m: { content?: { text?: string }[] }) => (Array.isArray(m.content) ? m.content : []))
      .find((c: { text?: string }) => c.text?.startsWith('{"purpose":"memory.review"')).text;
    requests.push(JSON.parse(text) as ReviewInput);
    return toolCall(body.model, "finish_review", { outcome: "no_changes" });
  };
  server = await startSignedIn({ gatewayUrl: gateway.url, fetchImpl });
  const { memory, store } = server.host.plane;
  await server.client.call("PUT", "/api/settings/memory-extraction", { body: { enabled: true, everyNTurns: 2 } });
  const by = { by: "user" as const, sessionId: null };
  const line = memory.lines.add({ doc: "profile", text: "Lives in Porto." }, by).line;
  const other = store.createAgent({ name: "Other", avatar: "O", instructions: "" }).agent.id;
  memory.lines.add({ doc: "agent", agentId: other, text: "Private to the other agent." }, by);
  const id = await chat(server);
  await say(server, id, "Porto is great.");
  await settled(server, id, 1);
  memory.lines.replace(line.id, "Lives in Faro.", by);
  // Added by hand too, which corrects nothing that was said.
  memory.lines.add({ doc: "profile", text: "Has a cat." }, by);
  await say(server, id, "I like surfing.");
  await settled(server, id, 2);
  await work(server);
  expect(requests).toHaveLength(1);
  expect(requests[0]!.corrections).toEqual([{ was: "Lives in Porto.", now: "Lives in Faro." }]);
  expect(requests[0]!.sources.map((s) => [s.text, s.corrected])).toEqual([
    ["Porto is great.", true],
    ["I like surfing.", undefined],
  ]);
  expect(requests[0]!.memory.map((m) => m.text)).toEqual(["Lives in Faro.", "Has a cat."]);

  await say(server, id, "Faro is great.");
  await settled(server, id, 3);
  await server.client.call("PUT", "/api/settings/memory-extraction", { body: { everyNTurns: 100 } });
  await say(server, id, "So is the beach.");
  await settled(server, id, 4);
  memory.lines.remove(line.id, by);
  await server.client.call("PUT", "/api/settings/memory-extraction", { body: { everyNTurns: 2 } });
  await work(server);
  expect(requests).toHaveLength(1);
  expect(jobs(server).map((job) => job.status)).toEqual(["no_changes", "no_changes"]);
  expect(JSON.parse(jobs(server)[1]!.result!)).toMatchObject({ skipped: "corrected" });
});
