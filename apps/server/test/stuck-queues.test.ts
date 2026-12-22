// One thing that fails must not stop the others: a chat event its subscriber cannot take, and a trigger or run that
// throws when it is due. Each is tried again, then set aside where the user can see it and retry it.
import type { Trigger } from "@rei/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type BackgroundJob, EVENT_WAITS_MS, type LifecycleEvent } from "../src/background/service.ts";
import { FAILURE_WAITS_MS } from "../src/triggers/scheduler.ts";
import { startSignedIn, type TestServer } from "./helpers/server.ts";
import { chat, say, settled } from "./helpers/sessions.ts";

let server: TestServer | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await server?.destroy();
  server = undefined;
});

describe("chat events", () => {
  /** A subscriber that throws on the runs in `broken`, a clock to move, and what it took, in order. */
  async function setUp() {
    server = await startSignedIn();
    const { store, background } = server.host.plane;
    const started = store.clock.now();
    let ahead = 0;
    vi.spyOn(store.clock, "now").mockImplementation(() => started + ahead);
    const broken = new Set<string>();
    const taken: string[] = [];
    background.subscribe("probe", (event: LifecycleEvent) => {
      if (broken.has(event.id)) throw new Error("CANNOT_TAKE_IT");
      taken.push(event.id);
    });
    const add = (id: string, sessionId: string) =>
      store.db.run(
        "INSERT INTO lifecycle_outbox(id,kind,session_id,agent_id,created_at) VALUES(?,'run.completed',?,?,?)",
        id,
        sessionId,
        store.agents.defaultAgentId()!,
        store.clock.now(),
      );
    const setAside = () =>
      store.db.all<BackgroundJob>("SELECT * FROM background_jobs WHERE kind='chat.event' ORDER BY rowid");
    /** Waits out every try of an event that keeps failing. */
    const waitOut = () => {
      for (const wait of EVENT_WAITS_MS) {
        background.tick();
        ahead += wait;
      }
      background.tick();
    };
    return { store, background, broken, taken, add, setAside, waitOut };
  }

  it("one that fails holds only its own chat, then is set aside, and Retry delivers it", async () => {
    const { store, background, broken, taken, add, setAside, waitOut } = await setUp();
    const notices = vi.spyOn(store, "queueNotify");
    const a = await chat(server!);
    const b = await chat(server!);
    broken.add("a1");
    add("a1", a);
    add("a2", a);
    add("b1", b);
    background.tick();
    // The other chat goes on at once; the chat of the failing event keeps its order.
    expect(taken).toEqual(["b1"]);
    expect(setAside()).toEqual([]);

    waitOut();
    expect(taken).toEqual(["b1", "a2"]);
    expect(setAside()).toMatchObject([
      { status: "failed", session_id: a, diagnostic: "CANNOT_TAKE_IT", payload: '{"handler":"probe","eventId":"a1"}' },
    ]);
    expect(notices.mock.calls.map(([n]) => n.title)).toEqual(["Rei could not process a finished reply"]);
    background.tick();
    expect(setAside()).toHaveLength(1);

    broken.clear();
    const id = setAside()[0]!.id;
    expect((await server!.client.post(`/api/background/${id}/retry`, {})).body).toEqual({ retried: true });
    background.tick();
    await Promise.allSettled([...background.active.values()].map((x) => x.promise));
    expect(taken).toEqual(["b1", "a2", "a1"]);
    expect(setAside()).toMatchObject([{ status: "succeeded" }]);
  });

  it("one that works on a later try is not set aside, and one of a deleted chat leaves nothing behind", async () => {
    const { background, broken, taken, add, setAside, waitOut } = await setUp();
    const a = await chat(server!);
    broken.add("a1");
    add("a1", a);
    background.tick();
    broken.clear();
    background.tick();
    expect(taken).toEqual(["a1"]);

    broken.add("gone");
    add("gone", "ses_gone");
    waitOut();
    add("after", "ses_gone");
    background.tick();
    expect(taken).toEqual(["a1", "after"]);
    expect(setAside()).toEqual([]);
  });

  it("a memory review takes messages by when they were said, also when an older one arrives late", async () => {
    server = await startSignedIn();
    const { store, background, memoryMaintenance } = server.host.plane;
    await server.client.call("PUT", "/api/settings/memory-extraction", { body: { enabled: true, everyNTurns: 3 } });
    const id = await chat(server);
    for (let turn = 1; turn <= 2; turn++) {
      await say(server, id, `Message ${turn}`);
      await settled(server, id, turn);
    }
    background.tick();
    // As if the first message's event had been set aside and delivered after the second's.
    store.db.run(
      "UPDATE memory_review_sources SET seq = seq + 10 WHERE seq = (SELECT MIN(seq) FROM memory_review_sources)",
    );
    const newest = store.db.get<{ cut_entry_id: string }>(
      "SELECT cut_entry_id FROM memory_review_sources ORDER BY created_at DESC LIMIT 1",
    )!;
    memoryMaintenance.setEveryNTurns(2);
    const job = store.db.get<BackgroundJob>("SELECT * FROM background_jobs WHERE kind='memory.review'")!;
    expect(JSON.parse(job.payload)).toMatchObject({ cut: newest.cut_entry_id, through: 11 });
  });
});

describe("triggers", () => {
  async function setUp() {
    server = await startSignedIn();
    const { triggers, store } = server.host.plane;
    // Only the ticks the test makes: the scheduler's own timer would run them on the real clock.
    triggers.scheduler.stop();
    const make = (name: string): Trigger =>
      triggers.store.create({
        agentId: store.agents.defaultAgentId()!,
        createdBySessionId: null,
        fields: {
          name,
          start: { kind: "schedule", schedule: { kind: "daily", times: ["09:00"], timeZone: "UTC" } },
          action: { kind: "notify", message: `Hello from ${name}` },
          landing: "new",
          report: "on_change",
          hideInList: true,
          latenessMinutes: 120,
          catchUp: "once",
          overlap: "skip",
          profile: "standard",
          allow: [],
        },
      });
    return { triggers, store, make };
  }

  it("one whose time zone is no longer known does not stop the others, and is paused with a reason", async () => {
    const { triggers, store, make } = await setUp();
    const bad = make("Bad");
    const good = make("Good");
    const zone = (name: string) =>
      store.db.run(
        "UPDATE triggers SET schedule_json = json_set(schedule_json, '$.timeZone', ?) WHERE id = ?",
        name,
        bad.id,
      );
    zone("Nowhere/Gone");
    let now = triggers.store.row(good.id)!.next_fire_at! + 1_000;
    triggers.scheduler.tick(now);
    expect(triggers.store.runsOfTrigger(good.id)).toMatchObject([{ status: "succeeded" }]);
    expect(triggers.store.row(bad.id)!.status).toBe("active");

    // Between its tries it is left alone.
    const schedule = vi.spyOn(triggers.store, "schedule");
    triggers.scheduler.tick(now + 1_000);
    expect(schedule).not.toHaveBeenCalled();
    schedule.mockRestore();

    for (const wait of FAILURE_WAITS_MS) {
      now += wait;
      triggers.scheduler.tick(now);
    }
    expect(triggers.store.get(bad.id)).toMatchObject({ status: "paused", pausedReason: "failures" });
    expect(triggers.store.runsOfTrigger(bad.id)).toMatchObject([
      { status: "failed", reason: "Rei could not start this trigger at its time. Check its schedule and time zone." },
    ]);
    const notes = store.db.all<{ payload: string }>("SELECT payload FROM outbox WHERE kind = 'home_note'");
    expect(notes.some((n) => n.payload.includes('Paused \\"Bad\\"'))).toBe(true);

    // Mended and resumed, it fires again (the day after: the real clock is still before the time that failed).
    zone("UTC");
    triggers.store.setPaused(bad.id, false, "user", { log: false });
    triggers.scheduler.tick(triggers.store.row(bad.id)!.next_fire_at! + 86_400_000 + 1_000);
    expect(
      triggers.store
        .runsOfTrigger(bad.id)
        .map((run) => run.status)
        .sort(),
    ).toEqual(["failed", "succeeded"]);
  });

  it("a failing one does not make the scheduler spin", async () => {
    const { triggers, store, make } = await setUp();
    const bad = make("Bad");
    store.db.run(
      "UPDATE triggers SET next_fire_at = ?, schedule_json = json_set(schedule_json, '$.timeZone', 'Nowhere/Gone') WHERE id = ?",
      store.clock.now() - 1_000,
      bad.id,
    );
    const tick = vi.spyOn(triggers.scheduler, "tick");
    triggers.scheduler.start();
    await new Promise((resolve) => setTimeout(resolve, 300));
    triggers.scheduler.stop();
    expect(tick.mock.calls.length).toBeLessThan(5);
  });

  it("a run that cannot be finished is stopped, says so, and does not hold the others", async () => {
    const { triggers, store, make } = await setUp();
    const stuck = make("Stuck");
    const other = make("Other");
    const now = triggers.store.row(other.id)!.next_fire_at! + 1_000;
    const run = triggers.store.insertRun({ triggerId: stuck.id, scheduledAt: 1 })!;
    store.db.run("UPDATE trigger_runs SET started_at = 1 WHERE id = ?", run.id);
    const finalize = triggers.runner.finalize.bind(triggers.runner);
    vi.spyOn(triggers.runner, "finalize").mockImplementation((row) => {
      if (row.id === run.id) throw new Error("broken");
      finalize(row);
    });
    const notices = vi.spyOn(store, "queueNotify");
    let at = now;
    triggers.scheduler.tick(at);
    expect(triggers.store.runsOfTrigger(other.id)).toMatchObject([{ status: "succeeded" }]);
    expect(triggers.store.isRunning(stuck.id)).toBe(true);
    for (const wait of FAILURE_WAITS_MS) {
      at += wait;
      triggers.scheduler.tick(at);
    }
    expect(triggers.store.runRow(run.id)).toMatchObject({
      status: "failed",
      reason: "Rei hit an error handling this run, so it was stopped.",
    });
    expect(notices.mock.calls.map(([n]) => n.event)).toContain("trigger_failed");
  });
});
