// A chat far over its model's context window: the summary that makes room is itself too large for one request.
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { mapModelError } from "../src/pi/errors.ts";
import {
  type Context,
  carefulTokens,
  nextCut,
  readSummaryRequest,
  splitLargeSummaries,
} from "../src/pi/split-summary.ts";
import { until } from "./helpers/client.ts";
import { type Behavior, type FakeGateway, type Seen, startFakeGateway } from "./helpers/fake-gateway.ts";
import { STANDIN, startSignedIn, type TestServer } from "./helpers/server.ts";
import { chat, detail, say, settled } from "./helpers/sessions.ts";

const SUMMARY_PROMPT = "structured context checkpoint summary";
const TAIL = `\n</conversation>\n\nThe messages above are a conversation. Create a ${SUMMARY_PROMPT} of it.`;
const request = (conversation: string) => ({
  messages: [
    { role: "system", content: "Summarize." },
    { role: "user", content: [{ type: "text", text: `<conversation>\n${conversation}${TAIL}` }] },
  ],
});
const usage = (input: number) => ({
  input,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: input + 1,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});
const reply = (text: string, extra: Partial<AssistantMessage> = {}) =>
  ({
    role: "assistant",
    content: text ? [{ type: "text", text }] : [],
    stopReason: "stop",
    usage: usage(10),
    timestamp: 0,
    ...extra,
  }) as AssistantMessage;
const refused = () =>
  reply("", {
    stopReason: "error",
    errorMessage: "provider_error: HTTP 400: This model's maximum context length is 1000 tokens.",
    usage: usage(0),
  });
const textOf = (context: Context): string => (context.messages[1]!.content as { text: string }[])[0]!.text;
/** The stretch of the conversation one request carried, without the summary so far. */
const partOf = (text: string): string =>
  readSummaryRequest(request(text.slice("<conversation>\n".length, text.lastIndexOf(TAIL))))!.conversation.replace(
    /^\[User\]: The conversation history before this point[\s\S]*?<\/summary>\n\n/,
    "",
  );
const lines = (n: number, size: number) =>
  Array.from({ length: n }, (_, i) => `[User]: message ${i} ${"word ".repeat(size)}`.trim()).join("\n\n");

describe("a summary made in parts", () => {
  it("sends every part of the conversation once, in order, each with the summary so far, within the window", async () => {
    const seen: string[] = [];
    const complete = splitLargeSummaries(async (_model, context, options) => {
      seen.push(textOf(context));
      expect(carefulTokens(textOf(context)) + options!.maxTokens!).toBeLessThan(20_000);
      return reply(`summary ${seen.length}`);
    });
    const conversation = lines(60, 500);
    const out = await complete({ provider: "p", id: "m", contextWindow: 20_000 }, request(conversation), {
      maxTokens: 13_000,
    });
    expect(seen.length).toBeGreaterThan(2);
    expect(seen.map(partOf).join("\n\n")).toBe(conversation);
    expect(seen[0]).not.toContain("<summary>");
    expect(seen[2]).toContain("<summary>\nsummary 2\n</summary>\n\n[User]: message");
    expect(seen.every((text) => text.endsWith(TAIL))).toBe(true);
    expect(out.content).toEqual([{ type: "text", text: `summary ${seen.length}` }]);
    // Pi records one call: it must count what all of them used.
    expect(out.usage.input).toBe(10 * seen.length);
  });

  it("asks once when the conversation fits, and never touches another call", async () => {
    let calls = 0;
    const complete = splitLargeSummaries(async () => {
      calls++;
      return reply("ok");
    });
    await complete({ provider: "p", id: "m", contextWindow: 128_000 }, request(lines(5, 50)), { maxTokens: 13_000 });
    expect(calls).toBe(1);
    const other = { messages: [{ role: "user", content: "x".repeat(500_000) }] };
    expect(readSummaryRequest(other)).toBeUndefined();
    await complete({ provider: "p", id: "m", contextWindow: 1_000 }, other, {});
    expect(calls).toBe(2);
  });

  it("makes the parts smaller when the provider refuses them, also with no known window", async () => {
    const limit = 9_000;
    const accepted: string[] = [];
    let refusals = 0;
    const complete = splitLargeSummaries(async (_model, context) => {
      if (textOf(context).length > limit) {
        refusals++;
        return refused();
      }
      accepted.push(textOf(context));
      return reply("so far");
    });
    // Chinese: about one token a character, which the usual estimate counts as a quarter of that.
    const conversation = Array.from({ length: 40 }, (_, i) => `[User]: 第 ${i} 則 ${"內容".repeat(400)}`).join("\n\n");
    const out = await complete({ provider: "p", id: "m", contextWindow: 0 }, request(conversation), {});
    expect(out.stopReason).toBe("stop");
    expect(accepted.map(partOf).join("\n\n")).toBe(conversation);
    expect(refusals).toBeLessThan(6);
  });

  it("goes on from the last good part when Pi tries again, and reports a failure as it is", async () => {
    let calls = 0;
    const complete = splitLargeSummaries(async () => {
      calls++;
      return calls === 3
        ? reply("", { stopReason: "error", errorMessage: "provider_error: HTTP 503: overloaded" })
        : reply("so far");
    });
    const run = () =>
      complete({ provider: "p", id: "m", contextWindow: 20_000 }, request(lines(60, 500)), { maxTokens: 13_000 });
    expect(await run()).toMatchObject({ stopReason: "error", errorMessage: expect.stringContaining("503") });
    const total = calls;
    expect((await run()).stopReason).toBe("stop");
    const again = calls - total;
    calls = 100;
    await run();
    expect(again).toBe(calls - 100 - 2); // the two parts that worked were not paid for twice
  });

  it("gives up with the provider's reason when even a small part is refused", async () => {
    let calls = 0;
    const complete = splitLargeSummaries(async () => {
      calls++;
      return refused();
    });
    const out = await complete({ provider: "p", id: "m", contextWindow: 20_000 }, request(lines(60, 500)), {});
    expect(out.stopReason).toBe("error");
    expect(calls).toBeLessThan(8);
  });

  it("cuts before a message where it can, inside a very long one where it must, and never inside a character", () => {
    const text = lines(10, 100);
    expect(text.slice(nextCut(text, 0, 700))).toMatch(/^\n\n\[User\]: message/);
    const long = "😀".repeat(5_000);
    const cut = nextCut(long, 0, 1_001);
    expect(cut).toBeGreaterThan(0);
    expect(long.slice(0, cut)).toBe("😀".repeat(cut / 2));
  });
});

describe("the reason a chat could not be summarized", () => {
  it("is named, instead of pointing to an Inspect with nothing in it", () => {
    const failed = (cause: string) => mapModelError(`Compaction failed: Summarization failed: ${cause}`);
    expect(failed("provider_error: HTTP 429: rate limit").code).toBe("rate_limited");
    expect(failed("context_too_large: This chat needs too much.")).toMatchObject({
      code: "context_too_large",
      message: "This chat needs too much.",
    });
    for (const text of ["Compaction failed: Summarization produced no text", "Compaction was aborted"])
      expect(mapModelError(text)).toMatchObject({
        code: "compaction_failed",
        message: expect.stringMatching(/could not summarize/),
      });
  });
});

describe("a chat far over its model's window", () => {
  let server: TestServer | undefined;
  let gateway: FakeGateway | undefined;
  afterEach(async () => {
    await server?.destroy();
    await gateway?.close();
    server = undefined;
    gateway = undefined;
  });
  const isSummary = (r: Seen) => r.raw.includes(SUMMARY_PROMPT);

  /** Twelve long exchanges with a large model, which then turns out to take only `limit` bytes a request. */
  async function longChat(limit: number, summary: (r: Seen) => Behavior = () => ({ kind: "text", text: "So far." })) {
    let small = false;
    gateway = await startFakeGateway({
      bearer: STANDIN,
      behavior: (r) => {
        if (small && r.raw.length > limit)
          return {
            kind: "status",
            status: 400,
            body: JSON.stringify({
              error: {
                code: "context_length_exceeded",
                message: "This model's maximum context length is 60000 tokens.",
              },
            }),
          };
        return isSummary(r) ? summary(r) : { kind: "text", text: "Reply." };
      },
    });
    server = await startSignedIn({ gatewayUrl: gateway.url });
    const id = await chat(server);
    for (let i = 1; i <= 12; i++) {
      await say(server, id, `fact ${i}: ${`word${i} `.repeat(4_000)}`);
      await settled(server, id, i);
    }
    small = true;
    await server.client.call("PUT", "/api/settings/context", { body: { compaction: { keepRecentTokens: 5_000 } } });
    return { s: server, id };
  }

  it("is summarized in parts and answers", async () => {
    const { s, id } = await longChat(150_000);
    await say(s, id, "does it still work?");
    const done = await settled(s, id, 13);
    expect(done.runs.at(-1)?.status).toBe("completed");
    expect(done.messages.filter((m) => m.role === "compaction")).toHaveLength(1);
    const parts = gateway!.seen.filter((r) => isSummary(r) && r.raw.length <= 150_000);
    expect(parts.length).toBeGreaterThan(1);
    // Nothing of the older conversation is left out of the summary.
    for (let i = 1; i <= 11; i++) expect(parts.some((r) => r.raw.includes(`fact ${i}: `))).toBe(true);
  }, 60_000);

  it("can be compacted by hand, and says why when that fails", async () => {
    const { s, id } = await longChat(150_000, () => ({ kind: "status", status: 402, body: "{}" }));
    const compact = async () => {
      const requestId = crypto.randomUUID();
      await s.client.post(`/api/sessions/${id}/compact`, { requestId });
      return until(
        async () => {
          const r = (await s.client.get(`/api/sessions/${id}/compact/${requestId}`)).body;
          return ["accepted", "running", "pending_placement"].includes(r.status) ? undefined : r;
        },
        30_000,
        "the compaction to end",
      );
    };
    expect(await compact()).toMatchObject({
      status: "failed",
      error: { message: expect.stringMatching(/could not summarize.*quota or billing limit/) },
    });
    gateway!.setBehavior(() => ({ kind: "text", text: "So far." }));
    expect(await compact()).toMatchObject({ status: "applied" });
    expect((await detail(s, id)).messages.at(-1)?.role).toBe("compaction");
  }, 60_000);
});
