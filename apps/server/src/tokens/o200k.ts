// One o200k_base encoder for the whole process. Building a Tiktoken instance fills a map over the vocabulary's ~200k
// tokens, about 50 MB of heap, so every module that counts tokens shares this one instead of keeping its own: three
// copies once held about 150 MB of the control plane's live heap.
import { Tiktoken } from "js-tiktoken/lite";
import o200k from "js-tiktoken/ranks/o200k_base";

let encoder: Tiktoken | undefined;

/** The shared o200k_base encoder, built on the first call. Callers keep their own special-token policy on `encode`. */
export function o200kEncoder(): Tiktoken {
  if (encoder === undefined) encoder = new Tiktoken(o200k);
  return encoder;
}
