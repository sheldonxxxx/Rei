import { describe, expect, it } from "vitest";
import type { PendingMessage } from "../state/session.ts";
import { clearPendingSends, loadPendingSends, storePendingSends } from "./pendingSends.ts";

const pending = (requestId: string, over: Partial<PendingMessage> = {}): PendingMessage => ({
  requestId,
  text: `text ${requestId}`,
  createdAt: 1,
  sending: true,
  ...over,
});

describe("pending sends", () => {
  it("come back in order after the tab is gone, as failed sends that can be retried", () => {
    storePendingSends("s1", [], [pending("b", { createdAt: 2 }), pending("a", { error: "Not sent. Offline." })]);
    sessionStorage.clear(); // the tab was closed
    expect(loadPendingSends("s1")).toEqual([
      pending("a", { sending: false, error: "Not sent. Offline." }),
      pending("b", { createdAt: 2, sending: false, error: "Delivery was interrupted. Retry to confirm." }),
    ]);
    expect(loadPendingSends("s2")).toEqual([]);
  });

  it("are dropped once the server has them or they leave the list", () => {
    const [a, b, c] = [pending("a"), pending("b"), pending("c")];
    storePendingSends("s1", [], [a, b, c]);
    storePendingSends("s1", [a, b, c], [{ ...a, messageId: "m1", sending: false }, c]);
    expect(loadPendingSends("s1").map((p) => p.requestId)).toEqual(["c"]);
  });

  it("of two tabs on one chat do not overwrite each other", () => {
    storePendingSends("s1", [], [pending("tab1")]);
    storePendingSends("s1", [], [pending("tab2", { createdAt: 2 })]);
    expect(loadPendingSends("s1").map((p) => p.requestId)).toEqual(["tab1", "tab2"]);
  });

  it("does not bring back a message another tab already gave up on", () => {
    const old = pending("old", { error: "Not sent." });
    storePendingSends("s1", [], [old]);
    storePendingSends("s1", [old], []); // discarded in the other tab
    storePendingSends("s1", [old], [old, pending("new")]); // this tab still shows it, and sends another
    expect(loadPendingSends("s1").map((p) => p.requestId)).toEqual(["new"]);
  });

  it("takes over the list an earlier version kept in session storage", () => {
    sessionStorage.setItem("rei:pending:s1", JSON.stringify([pending("a"), pending("sent", { messageId: "m1" })]));
    expect(loadPendingSends("s1").map((p) => p.requestId)).toEqual(["a"]);
    expect(sessionStorage.getItem("rei:pending:s1")).toBeNull();
    expect(loadPendingSends("s1").map((p) => p.requestId)).toEqual(["a"]);
  });

  it("ignores what it cannot read, and forgets a deleted chat", () => {
    localStorage.setItem("rei:pending:s1:x", "{not json");
    storePendingSends("s1", [], [pending("a")]);
    expect(loadPendingSends("s1")).toHaveLength(1);
    clearPendingSends("s1");
    expect(localStorage.length).toBe(0);
  });
});
