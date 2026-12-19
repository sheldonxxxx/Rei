import type { Message, MessagePart } from "@rei/protocol";
import { describe, expect, it } from "vitest";
import { placeApprovalCards, wholeReplies } from "./approvals.ts";

const msg = (over: Partial<Message>): Message => ({ id: "m", role: "assistant", runId: "r1", ...over }) as Message;
const card = (id: string, createdAt: number, over: Partial<Message> = {}) =>
  msg({ id, role: "approval", approval: { createdAt, status: "approved" } as Message["approval"], ...over });
const text = (value: string, at?: number): MessagePart => ({
  type: "text",
  text: value,
  ...(at === undefined ? {} : { at }),
});
const order = (messages: Message[]) =>
  placeApprovalCards(messages)
    .map((m) => [m.id, ...(m.parts ?? []).map((p) => (p.type === "text" ? p.text : "surface"))].join(":"))
    .join(" ");

describe("placeApprovalCards", () => {
  const user = msg({ id: "u1", role: "user" });

  const waiting = (id: string, createdAt: number, over: object = {}) =>
    card(id, createdAt, { approval: { createdAt, status: "pending", ...over } as Message["approval"] });

  it("keeps a card waiting for an answer last, below later updates and messages", () => {
    const reply = msg({ id: "a1", status: "complete", parts: [text("One", 1), text("Done", 3)] });
    const next = msg({ id: "u2", role: "user", runId: "r2" });
    expect(order([user, reply, waiting("ap1", 2), next])).toBe("u1 a1:One:Done u2 ap1");
    expect(order([user, waiting("ap1", 2, {}), next])).toBe("u1 u2 ap1");
  });

  it("keeps requests decided together last until all are answered", () => {
    const reply = msg({ id: "a1", parts: [text("One", 1), text("Done", 4)] });
    const first = card("ap1", 2, {
      approval: { createdAt: 2, status: "approved", groupId: "g" } as Message["approval"],
    });
    expect(order([user, reply, first, waiting("ap2", 2, { groupId: "g" })])).toBe("u1 a1:One:Done ap1 ap2");
  });

  it("puts a card just decided after everything written so far", () => {
    const reply = msg({ id: "a1", status: "streaming", text: "One\n\nTwo", parts: [text("One", 1), text("Two", 3)] });
    const [, head, asked, tail] = placeApprovalCards([user, reply, card("ap1", 4)]);
    expect(head).toMatchObject({ id: "a1", parts: reply.parts, status: "complete", runId: null, whole: reply });
    expect(asked!.id).toBe("ap1");
    // What the run does next shows under the card.
    expect(tail).toMatchObject({ id: "a1~2", status: "streaming", text: "", runId: "r1", whole: reply });
    expect(tail!.parts).toBeUndefined();
  });

  it("keeps each card between the updates written before and after it", () => {
    const reply = msg({ id: "a1", status: "complete", parts: [text("One", 1), text("Two", 3), text("Done", 6)] });
    expect(order([user, reply, card("ap1", 2), card("ap2", 4), card("ap3", 5)])).toBe(
      "u1 a1:One ap1 a1~1:Two ap2 ap3 a1~2:Done",
    );
  });

  it("puts the card above a reply that only has its answer, or does not say when it was written", () => {
    expect(order([user, msg({ id: "a1", text: "Sent." }), card("ap1", 2)])).toBe("u1 ap1 a1");
    expect(order([user, msg({ id: "a1", parts: [text("One"), text("Two")] }), card("ap1", 2)])).toBe(
      "u1 ap1 a1:One:Two",
    );
  });

  it("leaves the ending, files and actions to the last piece", () => {
    const reply = msg({
      id: "a1",
      status: "complete",
      text: "One\n\nDone",
      parts: [text("One", 1), text("Done", 3)],
      forkable: true,
      finishedAt: 9,
      attachments: [{ id: "f1" }] as Message["attachments"],
    });
    const [head, , tail] = placeApprovalCards([reply, card("ap1", 2)]);
    expect(head).not.toHaveProperty("forkable");
    expect(head).not.toHaveProperty("finishedAt");
    expect(head).not.toHaveProperty("attachments");
    expect(tail).toMatchObject({ forkable: true, finishedAt: 9, attachments: [{ id: "f1" }], text: reply.text });
  });

  it("puts a cut reply back together where it began", () => {
    const reply = msg({ id: "a1", status: "complete", parts: [text("One", 1), text("Done", 3)] });
    const asked = card("ap1", 2);
    expect(wholeReplies(placeApprovalCards([user, reply, asked]))).toEqual([user, reply, asked]);
  });

  it("leaves a card with no run, or whose reply is not in view, where it is", () => {
    const reply = msg({ id: "a1" });
    expect(order([user, reply, card("ap1", 2, { runId: null }), card("ap2", 2, { runId: "r9" })])).toBe(
      "u1 a1 ap1 ap2",
    );
  });

  it("returns the same list when there is nothing to place", () => {
    const list = [user, card("ap1", 2)];
    expect(placeApprovalCards(list)).toBe(list);
  });

  it("places the card in the run's last reply when a continue added another", () => {
    expect(order([user, msg({ id: "a1" }), msg({ id: "a2" }), card("ap1", 2)])).toBe("u1 a1 ap1 a2");
  });
});
