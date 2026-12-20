import type { ReiConversationViewV2, SessionEvent } from "@rei/protocol";
import { describe, expect, it, vi } from "vitest";
import { ViewService } from "../src/conversation/view.ts";
import { createLogger } from "../src/util/log.ts";

const view = {
  version: 2,
  session: { id: "ses_1" },
  items: [],
  runs: {},
  before: null,
  live: undefined,
  overlays: [],
} as unknown as ReiConversationViewV2;

type CloseState = { generation: number; closing: boolean; done: Promise<void> | undefined };
const openState = (generation = 0): CloseState => ({ generation, closing: false, done: undefined });

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

function fixture(snapshot: () => Promise<ReiConversationViewV2>, closeState: () => CloseState = () => openState()) {
  const logs: string[] = [];
  const row = { id: "ses_1", tree_id: "tr_1", pi_conversation_id: "c1" };
  const store = {
    sessions: {
      getSessionRow: (id: string) => (id === row.id ? row : undefined),
      getSession: (id: string) => (id === row.id ? { id } : undefined),
    },
    events: { subscribe: () => () => undefined },
    runs: { forSession: () => [] },
    manualCompactions: { open: () => [] },
    branchesOf: () => [],
    overlaysFor: () => [],
  };
  const treeApi = {
    get: () => undefined,
    open: vi.fn(),
    treeCloseState: vi.fn(closeState),
  };
  const log = createLogger(
    (line) => logs.push(line),
    () => 1,
  );
  const views = new ViewService({ store: store as never, trees: treeApi as never, log });
  vi.spyOn(views, "snapshot").mockImplementation(snapshot);
  return { views, logs };
}

describe("ConversationView recompute failures", () => {
  it("waits for a closing workspace tree and delivers the initial snapshot once without a warning or resync", async () => {
    let calls = 0;
    let closing = false;
    let generation = 0;
    const closeGate = deferred();
    const firstCall = deferred();
    const { views, logs } = fixture(
      async () => {
        calls++;
        if (calls === 1) {
          closing = true;
          generation++;
          firstCall.resolve();
          throw new Error("Harness is closed");
        }
        return view;
      },
      () => (closing ? { generation, closing: true, done: closeGate.promise } : openState(generation)),
    );
    const events: SessionEvent[] = [];
    const pending = views.subscribe("ses_1", (event) => events.push(event));
    await firstCall.promise;
    await Promise.resolve();
    expect(calls).toBe(1);
    expect(events).toEqual([]);
    closing = false;
    closeGate.resolve();
    const done = await pending;
    done();
    expect(calls).toBe(2);
    expect(logs.some((line) => line.includes("view.recompute_failed"))).toBe(false);
    expect(events.some((event) => event.type === "resync_required")).toBe(false);
    expect(events.filter((event) => event.type === "snapshot")).toHaveLength(1);
  });

  it("keeps retrying across back-to-back closes until one snapshot is delivered", async () => {
    let calls = 0;
    let closing = true;
    let generation = 0;
    const gates = [deferred(), deferred()];
    const arrived = [deferred(), deferred()];
    const { views, logs } = fixture(
      async () => {
        calls++;
        if (calls <= 2) {
          generation++;
          arrived[calls - 1]!.resolve();
          throw new Error("Harness is closed");
        }
        return view;
      },
      () => (closing ? { generation, closing: true, done: gates[generation - 1]?.promise } : openState(generation)),
    );
    const events: SessionEvent[] = [];
    const pending = views.subscribe("ses_1", (event) => events.push(event));
    await arrived[0]!.promise;
    expect(calls).toBe(1);
    gates[0]!.resolve();
    await arrived[1]!.promise;
    expect(calls).toBe(2);
    closing = false;
    gates[1]!.resolve();
    const done = await pending;
    done();
    expect(calls).toBe(3);
    expect(logs.some((line) => line.includes("view.recompute_failed"))).toBe(false);
    expect(events.filter((event) => event.type === "snapshot")).toHaveLength(1);
  });

  it("recognizes a tree close that finished during the recompute from the generation counter", async () => {
    let generation = 0;
    let calls = 0;
    const { views, logs } = fixture(
      async () => {
        calls++;
        if (calls === 1) {
          generation++;
          throw new Error("the tree was swapped");
        }
        return view;
      },
      () => openState(generation),
    );
    const events: SessionEvent[] = [];
    const done = await views.subscribe("ses_1", (event) => events.push(event));
    done();
    expect(calls).toBe(2);
    expect(logs.some((line) => line.includes("view.recompute_failed"))).toBe(false);
    expect(events.filter((event) => event.type === "snapshot")).toHaveLength(1);
  });

  it("serializes concurrent subscribers behind one recompute and gives each one snapshot", async () => {
    let calls = 0;
    const started = deferred();
    const gate = deferred();
    const { views } = fixture(async () => {
      calls++;
      started.resolve();
      await gate.promise;
      return view;
    });
    const first: SessionEvent[] = [];
    const second: SessionEvent[] = [];
    const firstDone = views.subscribe("ses_1", (event) => first.push(event));
    const secondDone = views.subscribe("ses_1", (event) => second.push(event));
    await started.promise;
    expect(calls).toBe(1);
    gate.resolve();
    const [done1, done2] = await Promise.all([firstDone, secondDone]);
    done1();
    done2();
    expect(calls).toBe(1);
    expect(first.filter((event) => event.type === "snapshot")).toHaveLength(1);
    expect(second.filter((event) => event.type === "snapshot")).toHaveLength(1);
  });

  it("logs structured, redacted classifyError fields on a real recompute failure", async () => {
    const failure = Object.assign(new Error("database is locked: secret text"), { code: "db_locked" });
    const { views, logs } = fixture(async () => {
      throw failure;
    });
    await views.subscribe("ses_1", () => undefined);
    const line = logs.find((entry) => entry.includes("view.recompute_failed"));
    expect(line).toBeDefined();
    expect(line).not.toContain("secret text");
    expect(JSON.parse(line!)).toMatchObject({
      event: "view.recompute_failed",
      errorCode: "db_locked",
      errorClass: "Error",
    });
  });
});
