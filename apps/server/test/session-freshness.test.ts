import { afterEach, describe, expect, it } from "vitest";
import { SESSION_ACTIVITY_TOUCH_MS } from "../src/store/store.ts";
import { startSignedIn, type TestServer } from "./helpers/server.ts";
import { chat } from "./helpers/sessions.ts";

let server: TestServer | undefined;
afterEach(async () => {
  await server?.destroy();
  server = undefined;
});

const activeRun = (sessionId: string, treeId: string, at: number) => ({
  id: "run_active_fixture",
  tree_id: treeId,
  session_id: sessionId,
  request_id: "req_active_fixture",
  status: "running" as const,
  error_code: null,
  error_message: null,
  user_message_id: "u:run_active_fixture",
  assistant_message_id: null,
  pi_submission_id: null,
  cancel_requested: 0,
  silent: 0,
  assigned_by: null,
  direct: 1,
  trigger_run_id: null,
  created_at: at,
  started_at: at,
  ended_at: null,
  role: "user" as const,
  kind: "input" as const,
  entry_id: null,
  answer_entry_id: null,
  settled: false,
  input_digest: null,
});

describe("session freshness during active runs", () => {
  it("advances updated_at past the throttle window, and ignores rapid steps inside it", async () => {
    server = await startSignedIn();
    const s = server;
    const id = await chat(s);
    const store = s.host.plane.store;
    const row = store.getSessionRow(id)!;
    store.runs.put(activeRun(id, row.tree_id, s.clock.now()));
    const recorder = s.host.plane.recorder;
    const finish = async (toolCallId: string) => {
      const step = recorder.beginTool({
        sessionId: id,
        runId: "run_active_fixture",
        toolCallId,
        toolName: "fixture",
        actionClass: null,
        summary: null,
        input: {},
      });
      await recorder.finishTool(step, {
        status: "ok",
        isError: false,
        output: [{ type: "text", text: "done" }],
      });
    };

    const before = store.getSessionRow(id)!.updated_at;
    s.clock.advance(10_000);
    await finish("call_inside_window");
    expect(store.getSessionRow(id)!.updated_at).toBe(before);

    s.clock.advance(SESSION_ACTIVITY_TOUCH_MS - 10_000 + 1_000);
    await finish("call_past_window");
    const updated = store.getSessionRow(id)!.updated_at;
    expect(updated).toBeGreaterThan(before);

    s.clock.advance(5_000);
    await finish("call_inside_next_window");
    expect(store.getSessionRow(id)!.updated_at).toBe(updated);
  });

  it("does not touch updated_at when steps finish without an active run", async () => {
    server = await startSignedIn();
    const s = server;
    const id = await chat(s);
    const store = s.host.plane.store;
    const row = store.getSessionRow(id)!;
    // A terminal run is present but not active: the control-plane callback must not refresh the session.
    store.runs.put({ ...activeRun(id, row.tree_id, s.clock.now()), status: "completed", ended_at: s.clock.now() });
    const recorder = s.host.plane.recorder;
    const before = store.getSessionRow(id)!.updated_at;
    s.clock.advance(SESSION_ACTIVITY_TOUCH_MS + 1_000);
    const step = recorder.beginTool({
      sessionId: id,
      runId: "run_active_fixture",
      toolCallId: "call_completed_run",
      toolName: "fixture",
      actionClass: null,
      summary: null,
      input: {},
    });
    await recorder.finishTool(step, {
      status: "ok",
      isError: false,
      output: [{ type: "text", text: "done" }],
    });
    expect(store.runs.nonTerminal(id)).toEqual([]);
    expect(store.getSessionRow(id)!.updated_at).toBe(before);
  });
});
