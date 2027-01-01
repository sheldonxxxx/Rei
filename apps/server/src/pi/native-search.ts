/** The function tool that OpenAI's built-in search replaces when native search is on. */
export const NATIVE_SEARCH_REPLACES = "web_search";
const SOURCES = "web_search_call.action.sources";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * An OpenAI Responses request that searches with OpenAI's built-in `web_search` tool: the function tool of the same name
 * is dropped so the model sees one search tool, and the sources are requested. Anything else is returned unchanged.
 */
export function withNativeSearch(payload: unknown): unknown {
  if (!isObj(payload)) return payload;
  const replaced = (t: unknown): boolean => isObj(t) && t.type === "function" && t.name === NATIVE_SEARCH_REPLACES;
  const tools = Array.isArray(payload.tools) ? payload.tools : [];
  const kept = tools.filter((t) => !replaced(t));
  // Tools added during the conversation are items of the input.
  const input = Array.isArray(payload.input)
    ? payload.input.flatMap((item) => {
        if (!isObj(item) || item.type !== "additional_tools" || !Array.isArray(item.tools)) return [item];
        if (!item.tools.some(replaced)) return [item];
        const rest = item.tools.filter((t) => !replaced(t));
        return rest.length > 0 ? [{ ...item, tools: rest }] : [];
      })
    : undefined;
  if (!kept.some((t) => isObj(t) && t.type === "web_search")) kept.push({ type: "web_search" });
  const include = Array.isArray(payload.include) ? payload.include : [];
  return {
    ...payload,
    ...(input ? { input } : {}),
    tools: kept,
    include: include.includes(SOURCES) ? include : [...include, SOURCES],
  };
}

/** Whether an OpenAI Responses stream event indicates OpenAI's built-in web search tool ran. */
export function isNativeSearchEvent(event: unknown): boolean {
  if (!isObj(event) || typeof event.type !== "string") return false;
  if (event.type.startsWith("response.web_search_call.")) return true;
  if (
    (event.type === "response.output_item.added" || event.type === "response.output_item.done") &&
    isObj(event.item) &&
    event.item.type === "web_search_call"
  )
    return true;
  if (
    (event.type === "response.completed" || event.type === "response.done" || event.type === "response.incomplete") &&
    isObj(event.response) &&
    Array.isArray(event.response.output) &&
    event.response.output.some((item) => isObj(item) && item.type === "web_search_call")
  )
    return true;
  return false;
}
