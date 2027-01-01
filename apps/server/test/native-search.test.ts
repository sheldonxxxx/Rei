import { describe, expect, it } from "vitest";
import { isNativeSearchEvent, withNativeSearch } from "../src/pi/native-search.ts";

describe("withNativeSearch", () => {
  it("swaps the web_search function tool for OpenAI's built-in tool and requests sources", () => {
    const out = withNativeSearch({
      model: "gpt-5",
      tools: [
        { type: "function", name: "web_search", parameters: {} },
        { type: "function", name: "web_fetch", parameters: {} },
      ],
    }) as { tools: unknown[]; include: string[] };
    expect(out.tools).toEqual([{ type: "function", name: "web_fetch", parameters: {} }, { type: "web_search" }]);
    expect(out.include).toEqual(["web_search_call.action.sources"]);
  });

  it("does not duplicate the built-in tool or the include entry", () => {
    const once = withNativeSearch({ tools: [], include: ["reasoning.encrypted_content"] });
    const twice = withNativeSearch(once) as { tools: unknown[]; include: string[] };
    expect(twice.tools).toEqual([{ type: "web_search" }]);
    expect(twice.include).toEqual(["reasoning.encrypted_content", "web_search_call.action.sources"]);
  });

  it("drops the function tool from tools added in the input too, and an item left without tools", () => {
    const fn = (name: string) => ({ type: "function", name });
    const user = { role: "user", content: "hi" };
    const out = withNativeSearch({
      input: [
        { type: "additional_tools", tools: [fn("web_search")] },
        user,
        { type: "additional_tools", tools: [fn("web_search"), fn("web_fetch")] },
      ],
    }) as { input: unknown[] };
    expect(out.input).toEqual([user, { type: "additional_tools", tools: [fn("web_fetch")] }]);
  });

  it("leaves a non-object payload alone", () => {
    expect(withNativeSearch(undefined)).toBeUndefined();
  });
});

describe("isNativeSearchEvent", () => {
  it("detects OpenAI Responses web search stream events", () => {
    expect(isNativeSearchEvent({ type: "response.web_search_call.in_progress" })).toBe(true);
    expect(isNativeSearchEvent({ type: "response.web_search_call.completed" })).toBe(true);
    expect(isNativeSearchEvent({ type: "response.output_item.added", item: { type: "web_search_call" } })).toBe(true);
    expect(isNativeSearchEvent({ type: "response.output_item.done", item: { type: "web_search_call" } })).toBe(true);
    expect(
      isNativeSearchEvent({ type: "response.completed", response: { output: [{ type: "web_search_call" }] } }),
    ).toBe(true);
    expect(isNativeSearchEvent({ type: "response.output_item.done", item: { type: "message" } })).toBe(false);
    expect(isNativeSearchEvent({ type: "response.completed", response: { output: [{ type: "message" }] } })).toBe(
      false,
    );
    expect(isNativeSearchEvent(null)).toBe(false);
  });
});
