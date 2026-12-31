import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Api } from "../api/client.ts";
import { GLOBAL_TYPES, useGlobalStream } from "./hooks.ts";

afterEach(() => vi.unstubAllGlobals());

describe("global stream types", () => {
  it("listens for the events that change the agent and session lists", () => {
    for (const type of ["snapshot", "agent.upserted", "agent.removed", "session.upserted", "session.removed"])
      expect(GLOBAL_TYPES).toContain(type);
  });

  it("listens for the companion change, so another tab's pick shows at once", () => {
    expect(GLOBAL_TYPES).toContain("companion.changed");
  });
});

describe("after a reconnect", () => {
  it("every page that refetches is told to, Spaces too, since changes may have been missed", () => {
    const listeners = new Map<string, (ev: { data: string; lastEventId: string }) => void>();
    vi.stubGlobal(
      "EventSource",
      class {
        readyState = 1;
        addEventListener(type: string, listener: (ev: { data: string; lastEventId: string }) => void) {
          listeners.set(type, listener);
        }
        close() {}
      },
    );
    const api = {} as Api;
    const { result } = renderHook(() => useGlobalStream(api, () => {}));
    const send = (type: string, data: object) =>
      act(() => listeners.get(type)!({ data: JSON.stringify(data), lastEventId: "" }));
    send("spaces.changed", { spaceId: "sp1" });
    const before = result.current.pageRev;
    expect(before).toMatchObject({ spaces: 1, spaceId: "sp1" });

    send("snapshot", { agents: [], sessions: [], approvals: [], takeovers: [], locationRequests: [] });
    const after = result.current.pageRev;
    for (const page of ["background", "triggers", "skills", "knowledge", "spaces"] as const)
      expect(after[page], page).toBe(before[page] + 1);
    // Any Space may have changed, not only the one named last.
    expect(after.spaceId).toBeNull();
  });
});
