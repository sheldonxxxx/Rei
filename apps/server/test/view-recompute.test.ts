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

function fixture(
  snapshot: () => Promise<ReiConversationViewV2>,
  trees: {
    isClosing?: () => boolean;
    closeGeneration?: () => number;
    whenClosing?: () => Promise<void> | undefined;
  } = {},
) {
  const logs: string[] = [];
  const row = { id: "ses_1", tree_id: "tr_1", pi_conversation_id: "c1" };
  const store = {
    getSessionRow: (id: string) => (id === row.id ? row : undefined),
    getSession: (id: string) => (id === row.id ? { id } : undefined),
    events: { subscribe: () => () => undefined },
    runs: { forSession: () => [] },
    manualCompactions: { open: () => [] },
    branchesOf: () => [],
    overlaysFor: () => [],
  };
  const treeApi = {
    get: () => undefined,
    open: vi.fn(),
    ...trees,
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
  it("waits for a closing workspace tree, retries once and delivers the initial snapshot without a warning or resync", async () => {
    let calls = 0;
    let closing = true;
    const whenClosing = vi.fn(async () => {
      closing = false;
    });
    const { views, logs } = fixture(
      async () => {
        calls++;
        if (closing) throw new Error("Harness is closed");
        return view;
      },
      {
        isClosing: () => closing,
        closeGeneration: () => 0,
        whenClosing,
      },
    );
    const events: SessionEvent[] = [];
    const done = await views.subscribe("ses_1", (event) => events.push(event));
    done();
    expect(whenClosing).toHaveBeenCalledWith("tr_1");
    expect(calls).toBe(2);
    expect(logs.some((line) => line.includes("view.recompute_failed"))).toBe(false);
    expect(events.some((event) => event.type === "resync_required")).toBe(false);
    expect(events.some((event) => event.type === "snapshot")).toBe(true);
  });

  it("recognizes a tree close that finished during the recompute from the generation counter", async () => {
    let generation = 0;
    const { views, logs } = fixture(
      async () => {
        generation++;
        throw new Error("the tree was swapped");
      },
      {
        isClosing: () => false,
        closeGeneration: () => generation,
      },
    );
    await views.subscribe("ses_1", () => undefined);
    expect(logs.some((line) => line.includes("view.recompute_failed"))).toBe(false);
  });

  it("stops after one retry when the tree stays closing, with no warning or resync", async () => {
    let calls = 0;
    const { views, logs } = fixture(
      async () => {
        calls++;
        throw new Error("Harness is closed");
      },
      {
        isClosing: () => true,
        closeGeneration: () => 0,
        whenClosing: async () => undefined,
      },
    );
    const done = await views.subscribe("ses_1", () => undefined);
    done();
    expect(calls).toBe(2);
    expect(logs.some((line) => line.includes("view.recompute_failed"))).toBe(false);
  });

  it("logs structured, redacted classifyError fields on a real recompute failure", async () => {
    const failure = Object.assign(new Error("database is locked: secret text"), { code: "db_locked" });
    const { views, logs } = fixture(
      async () => {
        throw failure;
      },
      { isClosing: () => false, closeGeneration: () => 0 },
    );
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
