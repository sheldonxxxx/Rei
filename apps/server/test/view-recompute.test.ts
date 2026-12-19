import type { ReiConversationViewV2, SessionEvent } from "@rei/protocol";
import { describe, expect, it, vi } from "vitest";
import { ViewService } from "../src/conversation/view.ts";
import { createLogger } from "../src/util/log.ts";
import { until } from "./helpers/client.ts";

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

function fixture(snapshot: () => Promise<ReiConversationViewV2>, closeState: () => CloseState = () => openState()) {
  const logs: string[] = [];
  let wake: (() => void) | undefined;
  const row = { id: "ses_1", tree_id: "tr_1", pi_conversation_id: "c1" };
  const store = {
    getSessionRow: (id: string) => (id === row.id ? row : undefined),
    getSession: (id: string) => (id === row.id ? { id } : undefined),
    events: {
      subscribe: (_stream: string, fn: (event: { type: string }) => void) => {
        wake = () => fn({ type: "session.updated" });
        return () => undefined;
      },
    },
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
  return { views, logs, notify: () => wake?.() };
}

describe("ConversationView recompute failures", () => {
  it("waits for a closing workspace tree, retries once and delivers the initial snapshot without a warning or resync", async () => {
    let calls = 0;
    let closing = false;
    let generation = 0;
    let settleClose: (() => void) | undefined;
    let closeDone: Promise<void> | undefined;
    const startClose = () => {
      closing = true;
      generation++;
      closeDone = new Promise<void>((resolve) => {
        settleClose = () => {
          closing = false;
          resolve();
        };
      });
    };
    const { views, logs } = fixture(
      async () => {
        calls++;
        if (calls === 1) {
          startClose();
          setTimeout(() => settleClose?.(), 0);
          throw new Error("Harness is closed");
        }
        return view;
      },
      () => (closing ? { generation, closing: true, done: closeDone } : openState(generation)),
    );
    const events: SessionEvent[] = [];
    const done = await views.subscribe("ses_1", (event) => events.push(event));
    done();
    expect(calls).toBe(2);
    expect(logs.some((line) => line.includes("view.recompute_failed"))).toBe(false);
    expect(events.some((event) => event.type === "resync_required")).toBe(false);
    expect(events.filter((event) => event.type === "snapshot")).toHaveLength(1);
  });

  it("recovers the initial snapshot after back-to-back closes during subscribe", async () => {
    let calls = 0;
    const { views, logs } = fixture(
      async () => {
        calls++;
        if (calls <= 2) throw new Error("Harness is closed");
        return view;
      },
      () => ({ generation: calls, closing: true, done: Promise.resolve() }),
    );
    const events: SessionEvent[] = [];
    const done = await views.subscribe("ses_1", (event) => events.push(event));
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
    expect(events.some((event) => event.type === "snapshot")).toBe(true);
  });

  it("stops after bounded retries when the tree stays closing, with no warning or resync", async () => {
    let calls = 0;
    const { views, logs } = fixture(
      async () => {
        calls++;
        throw new Error("Harness is closed");
      },
      () => ({ generation: calls, closing: true, done: Promise.resolve() }),
    );
    const done = await views.subscribe("ses_1", () => undefined);
    done();
    expect(calls).toBe(4);
    expect(logs.some((line) => line.includes("view.recompute_failed"))).toBe(false);
  });

  it("delivers the initial snapshot when a later recompute succeeds after closing retries were exhausted", async () => {
    let calls = 0;
    let ready = false;
    const { views, logs, notify } = fixture(
      async () => {
        calls++;
        if (!ready) throw new Error("Harness is closed");
        return view;
      },
      () => ({ generation: calls, closing: true, done: Promise.resolve() }),
    );
    const events: SessionEvent[] = [];
    const done = await views.subscribe("ses_1", (event) => events.push(event));
    expect(calls).toBe(4);
    expect(events).toEqual([]);
    ready = true;
    notify();
    await until(
      () => (events.some((event) => event.type === "snapshot") ? true : undefined),
      1_000,
      "the later snapshot",
    );
    done();
    expect(events.filter((event) => event.type === "snapshot")).toHaveLength(1);
    expect(logs.some((line) => line.includes("view.recompute_failed"))).toBe(false);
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
