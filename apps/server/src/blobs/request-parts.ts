import { utf8 } from "../util/encoding.ts";

/** Where the providers' request shapes keep the history: Responses, chat and messages APIs, Gemini. */
const HISTORY_KEYS = new Set(["input", "messages", "contents"]);

/**
 * The bytes of `JSON.stringify(payload)`, cut around each top-level value and each history item. A model request repeats
 * the whole history, so stored by these parts a message is kept once, not once in every later request.
 */
export function requestParts(payload: unknown): Uint8Array<ArrayBuffer>[] {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [utf8(JSON.stringify(payload))];
  const parts: Uint8Array<ArrayBuffer>[] = [];
  const add = (text: string) => parts.push(utf8(text));
  let separator = "{";
  for (const [key, value] of Object.entries(payload)) {
    if (HISTORY_KEYS.has(key) && Array.isArray(value)) {
      add(`${separator}${JSON.stringify(key)}:[`);
      // The comma goes with the item after it, so appending to the history changes no earlier part.
      for (const [i, item] of value.entries()) add(`${i ? "," : ""}${JSON.stringify(item) ?? "null"}`);
      add("]");
    } else {
      const text = JSON.stringify(value);
      if (text === undefined) continue;
      add(`${separator}${JSON.stringify(key)}:`);
      add(text);
    }
    separator = ",";
  }
  add(separator === "{" ? "{}" : "}");
  return parts;
}
