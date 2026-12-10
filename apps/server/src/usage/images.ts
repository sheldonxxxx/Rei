import { CODEX_IMAGE_MODEL, type ImageFailureReason, type ImageUsageResponse } from "@rei/protocol";
import type { Db } from "../db/db.ts";

const day = (n: number) => new Date(n).toISOString().slice(0, 10);
const REASONS: readonly ImageFailureReason[] = ["rate_limited", "busy", "sign_in_required", "blocked", "error"];
const tokens = (n: number | undefined) => Math.max(0, Math.round(n ?? 0) || 0);

/** Counters only: which model, how many requests, how they ended, how long and how many tokens. Never a prompt or an image. */
export function recordImageUsage(
  db: Db,
  now: number,
  request: {
    edit: boolean;
    ms: number;
    model?: string;
    inputTokens?: number;
    outputTokens?: number;
    failure?: ImageFailureReason;
  },
): void {
  db.run(
    `INSERT INTO image_usage (day, model, kind, outcome, reason, calls, total_ms, input_tokens, output_tokens)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)
     ON CONFLICT (day, model, kind, outcome, reason) DO UPDATE SET calls = calls + 1,
       total_ms = total_ms + excluded.total_ms, input_tokens = input_tokens + excluded.input_tokens,
       output_tokens = output_tokens + excluded.output_tokens`,
    day(now),
    (request.model ?? CODEX_IMAGE_MODEL).slice(0, 200),
    request.edit ? "edit" : "generate",
    request.failure ? "failed" : "succeeded",
    request.failure ?? "",
    Math.max(0, Math.round(request.ms) || 0),
    tokens(request.inputTokens),
    tokens(request.outputTokens),
  );
}

export function readImageUsage(db: Db, from: string, to: string): ImageUsageResponse {
  const rows = db.all<{
    model: string;
    kind: string;
    outcome: string;
    reason: string;
    calls: number;
    total_ms: number;
    input_tokens: number;
    output_tokens: number;
  }>(
    `SELECT model, kind, outcome, reason, SUM(calls) AS calls, SUM(total_ms) AS total_ms,
       SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens
     FROM image_usage WHERE day >= ? AND day <= ? GROUP BY model, kind, outcome, reason`,
    from,
    to,
  );
  type Row = (typeof rows)[number];
  const sum = (list: Row[], f: (r: Row) => boolean) => list.filter(f).reduce((n, r) => n + r.calls, 0);
  const average = (list: Row[]) => {
    const ok = list.filter((r) => r.outcome === "succeeded");
    const calls = ok.reduce((n, r) => n + r.calls, 0);
    return calls ? Math.round(ok.reduce((n, r) => n + r.total_ms, 0) / calls) : null;
  };
  const models = [...new Set(rows.map((r) => r.model))];
  return {
    requests: sum(rows, () => true),
    succeeded: sum(rows, (r) => r.outcome === "succeeded"),
    failed: sum(rows, (r) => r.outcome === "failed"),
    generated: sum(rows, (r) => r.kind === "generate"),
    edited: sum(rows, (r) => r.kind === "edit"),
    averageMs: average(rows),
    failures: REASONS.map((reason) => ({
      reason,
      calls: sum(rows, (r) => r.outcome === "failed" && r.reason === reason),
    })).filter((f) => f.calls > 0),
    byModel: models
      .map((model) => {
        const own = rows.filter((r) => r.model === model);
        return {
          model,
          requests: sum(own, () => true),
          succeeded: sum(own, (r) => r.outcome === "succeeded"),
          failed: sum(own, (r) => r.outcome === "failed"),
          averageMs: average(own),
          inputTokens: own.reduce((n, r) => n + r.input_tokens, 0),
          outputTokens: own.reduce((n, r) => n + r.output_tokens, 0),
        };
      })
      .sort((a, b) => b.requests - a.requests || a.model.localeCompare(b.model)),
  };
}
