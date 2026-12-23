// Summarizes a conversation that is larger than its model's context window.
//
// Pi's compaction sends everything it is about to replace in one request. When a chat is far over the window (usually
// because it moved to a smaller model) that request is refused too, and nothing could make the chat fit again. Rei then
// makes the summary in parts: each request carries the summary so far and the next stretch of the conversation, in the
// same form Pi uses when it compacts a chat that already starts with a summary. Pi sees one call and one answer.
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { fnv1a64Hex } from "../util/encoding.ts";
import { mapModelError } from "./errors.ts";

const OPEN = "<conversation>\n";
const CLOSE = "\n</conversation>\n\n";
/** Part of Pi's own instruction after the conversation; a request without it is not a compaction. */
const INSTRUCTION = "Create a structured context checkpoint summary";
const SUMMARY_OPEN =
  "[User]: The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const SUMMARY_CLOSE = "\n</summary>";
/** Tokens kept free for the instructions around a part, and for the estimate being off. */
const MARGIN_TOKENS = 2_000;
/** A part is never cut smaller than this: a model that refuses so little cannot summarize the chat at all. */
const MIN_PART_TOKENS = 1_000;
/** Unfinished summaries kept so that a retry goes on from the last part that worked. */
const MAX_UNFINISHED = 8;

interface SummaryRequest {
  head: string;
  conversation: string;
  /** Pi's instructions and the user's guidance. */
  tail: string;
}

export interface Context {
  messages: readonly { role: string; content: unknown }[];
}

interface Options {
  maxTokens?: number;
  signal?: AbortSignal;
}

/** The parts of Pi's compaction request, or undefined for any other call. */
export function readSummaryRequest(context: Context): SummaryRequest | undefined {
  const last = context.messages.at(-1);
  if (context.messages.length !== 2 || last?.role !== "user" || !Array.isArray(last.content)) return undefined;
  const block = last.content[0] as { type?: string; text?: string } | undefined;
  if (last.content.length !== 1 || block?.type !== "text" || !block.text?.startsWith(OPEN)) return undefined;
  // The last one: the conversation may quote the marker itself.
  const end = block.text.lastIndexOf(CLOSE);
  if (end < OPEN.length || !block.text.slice(end).includes(INSTRUCTION)) return undefined;
  return { head: OPEN, conversation: block.text.slice(OPEN.length, end), tail: block.text.slice(end) };
}

/**
 * A careful token count: about 3.5 characters a token, as pi-ai estimates, but one for each character of a script that
 * tokenizers barely compress (Chinese, Japanese, Korean, Indic, Thai). An estimate that is too low only costs a refused request.
 */
export function carefulTokens(text: string): number {
  let dense = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) >= 0x0900) dense++;
  return Math.ceil(dense + (text.length - dense) / 3.5);
}

/** How many characters from `from` fit in `tokens`, by the same count. */
function charsWithin(text: string, from: number, tokens: number): number {
  let left = tokens;
  let i = from;
  for (; i < text.length; i++) {
    left -= text.charCodeAt(i) >= 0x0900 ? 1 : 1 / 3.5;
    if (left < 0) break;
  }
  return i - from;
}

/** The end of the next part: before a message where possible, then before a paragraph, then inside one. */
export function nextCut(text: string, from: number, tokens: number): number {
  const limit = from + Math.max(1, charsWithin(text, from, tokens));
  if (limit >= text.length) return text.length;
  // A break in the first half would waste most of the request, so a long message is cut inside instead.
  const half = from + Math.floor((limit - from) / 2);
  for (const mark of ["\n\n[User]: ", "\n\n[", "\n\n", "\n"]) {
    const at = text.lastIndexOf(mark, limit);
    if (at > half) return at;
  }
  const low = text.charCodeAt(limit);
  return low >= 0xdc00 && low <= 0xdfff && limit - 1 > from ? limit - 1 : limit;
}

const isTooLarge = (message: AssistantMessage): boolean =>
  message.stopReason === "error" &&
  (isContextOverflow(message) ||
    ["context_too_large", "request_too_large"].includes(mapModelError(message.errorMessage).code));

/** What Pi accepts as a summary: a clean stop with text and no tool call. */
function summaryText(message: AssistantMessage): string | undefined {
  if (message.stopReason !== "stop" || message.content.some((block) => block.type === "toolCall")) return undefined;
  const text = message.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n")
    .trim();
  return text === "" ? undefined : text;
}

function addUsage(a: Usage, b: Usage): Usage {
  return {
    ...b,
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    totalTokens: a.totalTokens + b.totalTokens,
    cost: {
      input: a.cost.input + b.cost.input,
      output: a.cost.output + b.cost.output,
      cacheRead: a.cost.cacheRead + b.cost.cacheRead,
      cacheWrite: a.cost.cacheWrite + b.cost.cacheWrite,
      total: a.cost.total + b.cost.total,
    },
  };
}

interface Unfinished {
  summary: string;
  /** Characters of the conversation the summary covers. */
  done: number;
  partTokens: number;
}

interface ModelInfo {
  id: string;
  provider: string;
  contextWindow?: number;
}

export type CompleteSimple = (model: ModelInfo, context: Context, options?: Options) => Promise<AssistantMessage>;

/** Wraps `completeSimple`: a compaction request that the model cannot take whole is answered in parts; others pass. */
export function splitLargeSummaries(complete: CompleteSimple): CompleteSimple {
  const unfinished = new Map<string, Unfinished>();

  return async (model, context, options) => {
    const request = readSummaryRequest(context);
    if (!request) return complete(model, context, options);
    const { head, conversation, tail } = request;
    const window = model.contextWindow ?? 0;
    // A small window must hold the summary so far, the next part and the answer.
    const output = Math.min(options?.maxTokens ?? Infinity, window > 0 ? Math.floor(window / 4) : Infinity);
    const roomFor = window - (Number.isFinite(output) ? output : 0) - MARGIN_TOKENS;
    const key = `${model.provider}/${model.id}:${conversation.length}:${fnv1a64Hex(conversation + tail)}`;
    const resumed = unfinished.get(key);

    let usage: Usage | undefined;
    const call = async (ctx: Context, opts: Options | undefined) => {
      const reply = await complete(model, ctx, opts);
      usage = usage ? addUsage(usage, reply.usage) : reply.usage;
      return reply;
    };
    const answer = (reply: AssistantMessage): AssistantMessage => ({ ...reply, usage: usage ?? reply.usage });

    // One request while it may fit, as Pi sends it. pi-ai's estimate decides: it is the one the overflow check uses.
    if (!resumed && (window <= 0 || conversation.length / 3.5 <= roomFor)) {
      const whole = await call(context, options);
      if (!isTooLarge(whole)) return whole;
    }

    let { summary, done, partTokens }: Omit<Unfinished, "summary"> & { summary?: string } = resumed ?? {
      done: 0,
      // Refused whole with no known window: half of it is the next thing to try.
      partTokens: window > 0 ? roomFor : Math.floor(carefulTokens(conversation) / 2),
    };
    const first = context.messages[0]!;
    const last = context.messages[1]!;
    for (;;) {
      const before = summary === undefined ? "" : `${SUMMARY_OPEN}${summary}${SUMMARY_CLOSE}\n\n`;
      const budget = Math.max(MIN_PART_TOKENS, partTokens - carefulTokens(before));
      const end = nextCut(conversation, done, budget);
      const text = `${head}${before}${conversation.slice(done, end).replace(/^\n+/, "")}${tail}`;
      const reply = await call(
        { ...context, messages: [first, { ...last, content: [{ type: "text", text }] }] },
        { ...options, ...(Number.isFinite(output) ? { maxTokens: output } : {}) },
      );
      if (isTooLarge(reply)) {
        if (budget <= MIN_PART_TOKENS) return answer(reply);
        // The window is smaller than thought, or the text denser: half as much from here on.
        partTokens = Math.floor(Math.min(partTokens, carefulTokens(text)) / 2);
        continue;
      }
      const next = summaryText(reply);
      if (next === undefined) return answer(reply); // Pi decides whether to try again, and then goes on from here.
      if (end >= conversation.length) {
        unfinished.delete(key);
        return answer(reply);
      }
      summary = next;
      done = end;
      unfinished.delete(key);
      unfinished.set(key, { summary, done, partTokens });
      if (unfinished.size > MAX_UNFINISHED) unfinished.delete(unfinished.keys().next().value!);
      if (options?.signal?.aborted) return answer({ ...reply, content: [], stopReason: "aborted" });
    }
  };
}
