import { describe, expect, it } from "vitest";
import { Embedder, MAX_BATCH_INPUTS, MAX_BATCH_TOKENS, OMLX_MODEL } from "../src/memory/embedder.ts";
import { estimateTokens } from "../src/memory/text.ts";
import { DIMS } from "./helpers/fake-embedder.ts";

/** A provider whose answer to each input says which input it was, and that times out when `tooSlow` says so. */
function provider(tooSlow: (inputs: string[], call: number) => boolean = () => false) {
  const calls: string[][] = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    const { input } = JSON.parse(String(init?.body)) as { input: string[] };
    calls.push(input);
    if (tooSlow(input, calls.length)) throw new DOMException("aborted", "TimeoutError");
    return Response.json({
      data: input.map((text, index) => {
        const embedding = new Array<number>(DIMS).fill(0);
        embedding[Number(/#(\d+)/.exec(text)?.[1] ?? 0)] = 1;
        return { index, embedding };
      }),
    });
  };
  return { calls, embedder: new Embedder({ url: "http://e", model: OMLX_MODEL }, { fetch }) };
}

const texts = (count: number, words = 1) => Array.from({ length: count }, (_, i) => `#${i} ${"word ".repeat(words)}`);
/** Which input each vector came from: the order must survive batching and splitting. */
const order = (vectors: (Float32Array | null)[]) => vectors.map((v) => (v ? v.indexOf(1) : null));
const upTo = (count: number) => Array.from({ length: count }, (_, i) => i);
const numbers = (calls: string[][]) => calls.map((inputs) => inputs.map((t) => Number(/#(\d+)/.exec(t)?.[1] ?? -1)));

describe("embedding in batches", () => {
  it("bounds a call by the size of its text, not only by the number of inputs", async () => {
    const { calls, embedder } = provider();
    expect(order(await embedder.embedDocuments(texts(12, 800)))).toEqual(upTo(12));
    expect(calls.length).toBeGreaterThan(1);
    for (const inputs of calls)
      expect(inputs.reduce((sum, t) => sum + estimateTokens(t), 0)).toBeLessThanOrEqual(MAX_BATCH_TOKENS);
  });

  it("bounds a call by the number of inputs", async () => {
    const { calls, embedder } = provider();
    await embedder.embedDocuments(texts(MAX_BATCH_INPUTS + 1));
    expect(calls.map((c) => c.length)).toEqual([MAX_BATCH_INPUTS, 1]);
  });

  it("sends an input over the token bound alone", async () => {
    const calls: number[] = [];
    const embedder = new Embedder(
      {
        url: "http://e",
        model: "big",
        profile: {
          id: "big",
          repository: "big",
          revision: "1",
          quant: "none",
          dims: DIMS,
          pooling: "provider",
          // biome-ignore lint/suspicious/noTemplateCurlyInString: the profile's literal placeholder, not a JS template.
          docTemplate: "${t}",
          // biome-ignore lint/suspicious/noTemplateCurlyInString: the profile's literal placeholder, not a JS template.
          queryTemplate: "${q}",
          maxInputTokens: 8192,
          contextTokens: 8192,
        },
      },
      {
        fetch: async (_url, init) => {
          const { input } = JSON.parse(String(init?.body)) as { input: string[] };
          calls.push(input.length);
          return Response.json({ data: input.map((_, index) => ({ index, embedding: new Array(DIMS).fill(1) })) });
        },
      },
    );
    await embedder.embedDocuments(["short", "word ".repeat(4_000), "short"]);
    expect(calls).toEqual([1, 1, 1]);
  });

  it("halves a batch that times out until its parts get through", async () => {
    const { calls, embedder } = provider((inputs) => inputs.length > 2);
    expect(order(await embedder.embedDocuments(texts(8)))).toEqual(upTo(8));
    expect(calls.map((c) => c.length)).toEqual([8, 4, 2, 2, 4, 2, 2]);
  });

  it("skips the one input that still times out, and embeds the others", async () => {
    const { calls, embedder } = provider((inputs) => inputs.some((t) => t.includes("#2 ")));
    expect(order(await embedder.embedDocuments(texts(4)))).toEqual([0, 1, null, 3]);
    // Alone, then a tiny call to see that the provider answers at all, then alone once more.
    expect(numbers(calls)).toEqual([[0, 1, 2, 3], [0, 1], [2, 3], [2], [-1], [2], [3]]);
  });

  it("keeps an input whose second try gets through: the provider was only busy", async () => {
    const { embedder } = provider((_inputs, call) => call === 1);
    expect(order(await embedder.embedDocuments(texts(1)))).toEqual([0]);
  });

  it("fails, and skips nothing, when the provider answers no call in time", async () => {
    const { calls, embedder } = provider(() => true);
    await expect(embedder.embedDocuments(texts(4))).rejects.toMatchObject({ kind: "network", timedOut: true });
    expect(calls.map((c) => c.length)).toEqual([4, 2, 1, 1]);
  });

  it("treats a gateway timeout like its own, and splits nothing for other failures", async () => {
    const seen: number[] = [];
    const answering = (status: number | undefined) =>
      new Embedder(
        { url: "http://e", model: OMLX_MODEL },
        {
          fetch: async (_url, init) => {
            seen.push((JSON.parse(String(init?.body)) as { input: string[] }).input.length);
            if (status === undefined) throw new TypeError("fetch failed");
            return new Response("no", { status });
          },
        },
      );
    for (const status of [undefined, 502]) await expect(answering(status).embedDocuments(texts(4))).rejects.toThrow();
    expect(seen).toEqual([4, 4]);
    seen.length = 0;
    await expect(answering(504).embedDocuments(texts(4))).rejects.toMatchObject({ timedOut: true });
    expect(seen).toEqual([4, 2, 1, 1]);
  });
});
