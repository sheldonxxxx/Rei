import type { RunTrace, SessionTraceResponse } from "@rei/protocol";
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Api } from "../api/client.ts";
import { run, runTrace } from "../test/fixtures.ts";
import { useTrace } from "./useTrace.ts";

const trace = (n: number): RunTrace => runTrace({ run: run({ id: `r${n}`, status: "completed" }) });
/** Runs `from` down to `to`, newest first. */
const down = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => trace(from - i));

/** A session's runs, three to a page, as the server serves them. */
function setup(newest: number) {
  const server = { runs: down(newest, 1) };
  const getTrace = vi.fn(async (_id: string, before?: string) => {
    const start = before ? server.runs.findIndex((r) => r.run.id === before) + 1 : 0;
    const runs = server.runs.slice(start, start + 3);
    const more = start + 3 < server.runs.length;
    return { runs, next: more ? runs.at(-1)!.run.id : null } as unknown as SessionTraceResponse;
  });
  const api = { getTrace } as unknown as Api;
  const hook = renderHook(({ rev }) => useTrace(api, "s1", true, rev), { initialProps: { rev: "0" } });
  const ids = () => hook.result.current.runs.map((r) => r.run.id);
  let rev = 0;
  const refresh = async (runs: RunTrace[]) => {
    server.runs = runs;
    const calls = getTrace.mock.calls.length;
    hook.rerender({ rev: String(++rev) });
    await waitFor(() => expect(getTrace.mock.calls.length).toBeGreaterThan(calls), { timeout: 2000 });
    await act(async () => {});
  };
  const older = async () => {
    act(() => hook.result.current.loadOlder());
    await waitFor(() => expect(hook.result.current.loadingOlder).toBe(false));
  };
  return { hook, ids, refresh, older };
}

describe("useTrace", () => {
  it("keeps the run that a new one pushes off the newest page, with older pages loaded or not", async () => {
    const t = setup(8);
    await waitFor(() => expect(t.ids()).toEqual(["r8", "r7", "r6"]));
    await t.refresh(down(9, 1));
    expect(t.ids()).toEqual(["r9", "r8", "r7", "r6"]);

    await t.older();
    expect(t.ids()).toEqual(["r9", "r8", "r7", "r6", "r5", "r4"]);
    await t.refresh(down(10, 1));
    expect(t.ids()).toEqual(["r10", "r9", "r8", "r7", "r6", "r5", "r4"]);

    await t.older();
    expect(t.ids()).toEqual(["r10", "r9", "r8", "r7", "r6", "r5", "r4", "r3", "r2", "r1"]);
    expect(t.hook.result.current.hasOlder).toBe(false);
  });

  it("forgets a run the server removed", async () => {
    const t = setup(8);
    await waitFor(() => expect(t.ids()).toEqual(["r8", "r7", "r6"]));
    await t.refresh([trace(9), ...down(7, 1)]);
    expect(t.ids()).toEqual(["r9", "r7", "r6"]);
  });

  it("starts over when more runs passed than one page holds, so none is missing in between", async () => {
    const t = setup(8);
    await waitFor(() => expect(t.ids()).toEqual(["r8", "r7", "r6"]));
    await t.older();
    await t.refresh(down(14, 1));
    expect(t.ids()).toEqual(["r14", "r13", "r12"]);
    await t.older();
    expect(t.ids()).toEqual(["r14", "r13", "r12", "r11", "r10", "r9"]);
  });
});
