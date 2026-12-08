import type { DecisionRequest, ProviderConnection } from "@rei/protocol";
import { HttpError } from "./http.ts";

/** Native Workers AI inference is only invoked by the decision adapter. */
export function isWorkersAiRun(url: URL): boolean {
  if (url.hostname.replace(/\.$/, "") !== "api.cloudflare.com") return false;
  const path = url.pathname.replace(/%[0-9a-f]{2}/gi, (part) =>
    String.fromCharCode(Number.parseInt(part.slice(1), 16)),
  );
  return /^\/client\/v4\/accounts\/[^/]+\/ai\/run(?:\/|$)/.test(path);
}

export const MAX_DECISION_REQUEST_BYTES = 1024 * 1024;
const MAX_DECISION_RESPONSE_BYTES = 2 * 1024 * 1024;

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    return object(JSON.parse(text));
  } catch {
    return undefined;
  }
}

export function parseDecisionRequest(body: ArrayBuffer | undefined, connection: ProviderConnection): DecisionRequest {
  const value = body && parseObject(new TextDecoder().decode(body));
  if (!value) throw new HttpError(400, "bad_decision_request", "Send a JSON decision request.");
  if (typeof value.model !== "string" || !connection.models.includes(value.model))
    throw new HttpError(400, "decision_model_not_configured", "Choose a model saved on this decision provider.");
  if (typeof value.state !== "string" && !object(value.state) && !Array.isArray(value.state))
    throw new HttpError(400, "bad_decision_request", "State must be text or structured JSON.");
  const questions = object(value.questions);
  const entries = Object.entries(questions ?? {});
  if (entries.length < 1 || entries.length > 64)
    throw new HttpError(400, "bad_decision_request", "Send 1 to 64 named decision questions.");
  for (const [id, raw] of entries) {
    const question = object(raw);
    if (
      !/^[A-Za-z0-9_.-]{1,100}$/.test(id) ||
      (question?.type !== "noul" && question?.type !== "choice" && question?.type !== "score") ||
      typeof question.instructions !== "string" ||
      !question.instructions.trim()
    )
      throw new HttpError(400, "bad_decision_request", "Use named noul, choice or score questions with instructions.");
  }
  return { model: value.model, state: value.state, questions } as DecisionRequest;
}

export function decisionUpstream(connection: ProviderConnection, input: DecisionRequest) {
  if (connection.decisionApi === "cloudflare") {
    return {
      url: new URL(`${connection.baseUrl}/run/${input.model}`),
      body: JSON.stringify({ ...input, model: input.model.split("/").at(-1) }),
    };
  }
  return { url: new URL(`${connection.baseUrl}/systemone`), body: JSON.stringify(input) };
}

export async function readDecisionResponse(upstream: Response, cloudflare: boolean, input: DecisionRequest) {
  const badResponse = () =>
    new HttpError(502, "bad_decision_response", "The decision provider returned invalid answers.");
  const reader = upstream.body?.getReader();
  if (!reader) throw badResponse();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_DECISION_RESPONSE_BYTES) throw badResponse();
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  const raw = parseObject(text + decoder.decode());
  const response = cloudflare ? (raw?.success === true ? object(raw.result) : undefined) : raw;
  const answers = object(response?.answers);
  if (
    !response ||
    !answers ||
    Object.keys(answers).length !== Object.keys(input.questions).length ||
    !Object.keys(input.questions).every((id) => Object.hasOwn(answers, id) && object(answers[id]))
  )
    throw badResponse();
  return response;
}
