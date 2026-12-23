import type { ChatItem, Message } from "@rei/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildMessageReference,
  buildReferencePreview,
  formatReplyModelBlock,
  isReferenceableMessage,
  REPLY_MODEL_MAX_CHARS,
  REPLY_PREVIEW_MAX_CHARS,
} from "../src/conversation/reply-reference.ts";
import { until, ViewReader } from "./helpers/client.ts";
import { type FakeGateway, startFakeGateway } from "./helpers/fake-gateway.ts";
import { STANDIN, startSignedIn, type TestServer } from "./helpers/server.ts";
import { chat, detail, say, settled } from "./helpers/sessions.ts";

function makeMessage(overrides: Partial<ChatItem> = {}): ChatItem {
  return {
    id: "m1",
    sessionId: "s1",
    role: "user",
    runId: "r1",
    text: "Hello world",
    status: "complete",
    createdAt: 1,
    ...overrides,
  };
}

describe("reply-reference helpers", () => {
  it("accepts own user messages and finished non-empty assistant replies only", () => {
    expect(isReferenceableMessage(makeMessage({ role: "user", status: "complete" }))).toBe(true);
    expect(isReferenceableMessage(makeMessage({ role: "user", status: "pending" }))).toBe(true);
    expect(isReferenceableMessage(makeMessage({ role: "user", status: "aborted" }))).toBe(false);
    expect(isReferenceableMessage(makeMessage({ role: "user", from: { sessionId: "parent", title: "Parent" } }))).toBe(
      false,
    );
    expect(isReferenceableMessage(makeMessage({ internal: true }))).toBe(false);

    expect(isReferenceableMessage(makeMessage({ role: "assistant", status: "complete", text: "Answer" }))).toBe(true);
    expect(isReferenceableMessage(makeMessage({ role: "assistant", status: "aborted", text: "Partial" }))).toBe(true);
    expect(isReferenceableMessage(makeMessage({ role: "assistant", status: "streaming", text: "Partial" }))).toBe(
      false,
    );
    expect(isReferenceableMessage(makeMessage({ role: "assistant", status: "error", text: "Failed" }))).toBe(false);
    expect(isReferenceableMessage(makeMessage({ role: "assistant", status: "complete", text: "   " }))).toBe(false);
    expect(
      isReferenceableMessage(
        makeMessage({
          role: "assistant",
          status: "complete",
          text: "",
          attachments: [{ id: "a1", name: "report.pdf", mediaType: "application/pdf", size: 12 }],
        }),
      ),
    ).toBe(true);

    expect(isReferenceableMessage(makeMessage({ role: "notice", text: "Changed" }))).toBe(false);
    expect(isReferenceableMessage(makeMessage({ role: "approval", text: "Approve" }))).toBe(false);
    expect(isReferenceableMessage(makeMessage({ role: "trigger", text: "Cron" }))).toBe(false);
    expect(isReferenceableMessage(makeMessage({ role: "report", text: "Done" }))).toBe(false);
  });

  it("strips markdown, falls back to attachment names, and truncates previews to 200 chars", () => {
    const md = makeMessage({
      role: "assistant",
      text: "# Heading\n\nSee **bold**, _italic_, message_id, run_01, and [docs](https://example.com) with `code`.",
    });
    expect(buildReferencePreview(md)).toBe("Heading See bold, italic, message_id, run_01, and docs with code.");

    const oneFile = makeMessage({
      text: "",
      attachments: [{ id: "a1", name: "notes.txt", mediaType: "text/plain", size: 5 }],
    });
    expect(buildReferencePreview(oneFile)).toBe("notes.txt");

    const multiFile = makeMessage({
      text: "",
      attachments: [
        { id: "a1", name: "one.png", mediaType: "image/png", size: 5 },
        { id: "a2", name: "two.png", mediaType: "image/png", size: 5 },
        { id: "a3", name: "three.png", mediaType: "image/png", size: 5 },
      ],
    });
    expect(buildReferencePreview(multiFile)).toBe("one.png (+2)");

    const long = makeMessage({ text: "x".repeat(REPLY_PREVIEW_MAX_CHARS + 50) });
    const preview = buildReferencePreview(long);
    expect(Array.from(preview)).toHaveLength(REPLY_PREVIEW_MAX_CHARS);
    expect(preview.endsWith("…")).toBe(true);
  });

  it("formats quoted model blocks with truncation and read_chat hint", () => {
    const longText = "line one\n" + "a".repeat(REPLY_MODEL_MAX_CHARS + 50);
    const source = makeMessage({
      id: "a:123",
      role: "assistant",
      text: longText,
      attachments: [{ id: "f1", name: "chart.png", mediaType: "image/png", size: 100 }],
    });
    const ref = buildMessageReference(source);
    const block = formatReplyModelBlock("sess_1", ref, source);
    expect(block).toContain('Replying to earlier assistant message (message_id: "a:123"):');
    expect(block).toContain("> line one");
    expect(block).toContain("> [Attachments: chart.png]");
    expect(block).toContain('call read_chat with session_id="sess_1" and message_id="a:123"');
  });
});

let server: (TestServer & { totpSecret: string }) | undefined;
let gateway: FakeGateway | undefined;
afterEach(async () => {
  await server?.destroy();
  await gateway?.close();
  server = undefined;
  gateway = undefined;
});
const s = (): TestServer => server!;
const talk = async (id: string, text: string) => {
  const before = (await detail(s(), id)).runs.length;
  await say(s(), id, text);
  return settled(s(), id, before + 1);
};

describe("POST /api/sessions/:id/messages replyTo", () => {
  it("persists replyTo for assistant and user targets, streams it, and passes quoted context to the model", async () => {
    gateway = await startFakeGateway({
      bearer: STANDIN,
      behavior: (seen) => ({ kind: "text", text: `reply ${seen.n}: detailed answer` }),
    });
    server = await startSignedIn({ gatewayUrl: gateway.url });
    const id = await chat(s());
    const first = await talk(id, "first question");
    const firstUser = first.messages.find((m) => m.role === "user")!;
    const firstAssistant = first.messages.find((m) => m.role === "assistant")!;

    const reader = new ViewReader(await s().sse(`/api/sessions/${id}/stream`));
    try {
      gateway.seen.length = 0;
      const sendRes = await s().client.post(`/api/sessions/${id}/messages`, {
        requestId: "req-reply-1",
        text: "tell me more about that",
        replyTo: firstAssistant.id,
      });
      expect(sendRes.status).toBe(200);
      const after = await settled(s(), id, 2);
      const replyMsg = after.messages.find((m) => m.id === sendRes.body.messageId)!;
      expect(replyMsg.replyTo).toEqual({
        messageId: firstAssistant.id,
        role: "assistant",
        preview: "reply 1: detailed answer",
      });

      await reader.waitForView(
        (view) => view.items.some((m) => m.id === sendRes.body.messageId && m.replyTo?.messageId === firstAssistant.id),
        10_000,
        "streamed replyTo",
      );
      await until(() => gateway!.seen.length >= 1, 10_000, "model call");
      const raw = gateway.seen.find((c) => c.raw.includes("tell me more about that"))!.raw;
      const bodyText = JSON.parse(raw)
        .input.filter((item: { role?: string }) => item.role === "user")
        .flatMap((item: { content?: { text?: string }[] }) => (item.content ?? []).map((c) => c.text ?? ""))
        .join("\n");
      expect(bodyText).toContain(
        `Replying to earlier assistant message (message_id: ${JSON.stringify(firstAssistant.id)})`,
      );
      expect(bodyText).toContain("> reply 1: detailed answer");

      // Idempotent retry returns the same ids without failing or creating another run.
      const retryRes = await s().client.post(`/api/sessions/${id}/messages`, {
        requestId: "req-reply-1",
        text: "tell me more about that",
        replyTo: firstAssistant.id,
      });
      expect(retryRes.status).toBe(200);
      expect(retryRes.body).toEqual(sendRes.body);

      // Replying to own earlier user message also works.
      const sendUserReply = await s().client.post(`/api/sessions/${id}/messages`, {
        requestId: "req-reply-2",
        text: "clarifying my first point",
        replyTo: firstUser.id,
      });
      expect(sendUserReply.status).toBe(200);
      const after2 = await settled(s(), id, 3);
      expect(after2.messages.find((m) => m.id === sendUserReply.body.messageId)?.replyTo).toEqual({
        messageId: firstUser.id,
        role: "user",
        preview: "first question",
      });
    } finally {
      await reader.close();
    }
  });

  it("rejects invalid, cross-session, and non-referenceable replyTo targets with 400 bad_reply_to", async () => {
    server = await startSignedIn();
    const id = await chat(s());
    const otherId = await chat(s());
    const otherView = await talk(otherId, "secret from another chat");
    const otherMsg = otherView.messages.find((m) => m.role === "user")!;

    await s().client.call("PATCH", `/api/sessions/${id}`, { body: { profile: "strict" } });
    const withNotice = await detail(s(), id);
    const notice = withNotice.messages.find((m) => m.role === "notice")!;

    for (const badId of ["missing-id", otherMsg.id, notice.id]) {
      const res = await s().client.post(`/api/sessions/${id}/messages`, {
        requestId: `req-bad-${badId}`,
        text: "hi",
        replyTo: badId,
      });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("bad_reply_to");
    }
  });

  it("preserves replyTo on edit by default and clears it when clearReplyTo is true", async () => {
    gateway = await startFakeGateway({
      bearer: STANDIN,
      behavior: (seen) => ({ kind: "text", text: `answer ${seen.n}` }),
    });
    server = await startSignedIn({ gatewayUrl: gateway.url });
    const id = await chat(s());
    const first = await talk(id, "seed prompt");
    const target = first.messages.find((m) => m.role === "assistant")!;

    const sent = await s().client.post(`/api/sessions/${id}/messages`, {
      requestId: "req-reply-edit",
      text: "initial follow-up",
      replyTo: target.id,
    });
    expect(sent.status).toBe(200);
    await settled(s(), id, 2);

    // Edit without clearReplyTo keeps replyTo and re-injects quoted block into model input.
    gateway.seen.length = 0;
    const editedKeep = await s().client.post(`/api/sessions/${id}/edit`, {
      messageId: sent.body.messageId,
      text: "revised follow-up",
    });
    expect(editedKeep.status).toBe(200);
    const afterKeep = await settled(s(), id, 2);
    const keptMsg: Message = afterKeep.messages.find((m) => m.id === editedKeep.body.messageId)!;
    expect(keptMsg.replyTo).toEqual({
      messageId: target.id,
      role: "assistant",
      preview: "answer 1",
    });
    await until(() => gateway!.seen.some((c) => c.raw.includes("revised follow-up")), 10_000, "edited model call");
    const keptRaw = gateway.seen.find((c) => c.raw.includes("revised follow-up"))!.raw;
    const keptText = JSON.parse(keptRaw)
      .input.filter((item: { role?: string }) => item.role === "user")
      .flatMap((item: { content?: { text?: string }[] }) => (item.content ?? []).map((c) => c.text ?? ""))
      .join("\n");
    expect(keptText).toContain(`Replying to earlier assistant message (message_id: ${JSON.stringify(target.id)})`);

    // Edit with clearReplyTo removes replyTo.
    const editedClear = await s().client.post(`/api/sessions/${id}/edit`, {
      messageId: keptMsg.id,
      text: "plain follow-up",
      clearReplyTo: true,
    });
    expect(editedClear.status).toBe(200);
    const afterClear = await settled(s(), id, 2);
    const clearedMsg = afterClear.messages.find((m) => m.id === editedClear.body.messageId)!;
    expect(clearedMsg.replyTo).toBeUndefined();
  });
});
