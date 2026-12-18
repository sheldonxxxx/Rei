import {
  type SessionUsageResponse,
  type TopSessionsUsageResponse,
  USAGE_PURPOSES,
  type UsagePurpose,
} from "@rei/protocol";
import type { Db } from "../db/db.ts";
import { providerDisplayName } from "../providers/names.ts";
import { type Row, resolveRequestedWindow, totals, utcDay } from "./read.ts";

const DAY_MS = 86_400_000;
const TOP_SESSIONS = 10;

type GroupRow = Row & { session_id: string };

/** Counters per session, purpose and model from the model calls Rei recorded, shaped like `usage_daily` rows so the
 * same totals apply. Reads the validated per-call counts (`context_*`), the ones usage accounting is made from, and
 * leaves out calls not yet accounted. Cache hit leaves out each run's first call, as the daily counters do. The
 * daily counters outlive these calls; calls go with a deleted session, so these figures can be lower than Usage. */
function sessionRows(db: Db, where: { sessionId?: string; from?: number; to?: number }): GroupRow[] {
  const both = "i IS NOT NULL AND c IS NOT NULL";
  const conditions: string[] = [];
  const params: (string | number)[] = [];
  if (where.from !== undefined) {
    conditions.push("accounted >= ?");
    params.push(where.from);
  }
  if (where.to !== undefined) {
    conditions.push("accounted < ?");
    params.push(where.to);
  }
  return db.all<GroupRow>(
    `WITH calls AS (
       SELECT session_id, usage_purpose AS purpose, provider, model, run_id, usage_accounted_at AS accounted,
              context_input AS i, context_cached AS c, context_output AS o,
              ROW_NUMBER() OVER (PARTITION BY run_id ORDER BY started_at, id) AS n
         FROM steps
        WHERE usage_purpose IS NOT NULL AND usage_accounted_at IS NOT NULL AND session_id IS NOT NULL
          ${where.sessionId === undefined ? "" : "AND session_id = ?"}
     )
     SELECT session_id, purpose, COALESCE(provider, '') AS provider, COALESCE(model, '') AS model,
            '' AS day, '' AS agent_id,
            COALESCE(SUM(i), 0) AS input_total, COUNT(i) AS input_total_known,
            COALESCE(SUM(c), 0) AS input_cached, COUNT(c) AS input_cached_known,
            COALESCE(SUM(CASE WHEN ${both} THEN i - c END), 0) AS input_uncached,
            COUNT(CASE WHEN ${both} THEN 1 END) AS input_uncached_known,
            COALESCE(SUM(o), 0) AS output_total, COUNT(o) AS output_total_known,
            COALESCE(SUM(CASE WHEN i IS NOT NULL AND o IS NOT NULL THEN i + o END), 0) AS total_processed,
            COUNT(CASE WHEN i IS NOT NULL AND o IS NOT NULL THEN 1 END) AS total_processed_known,
            0 AS reasoning_output, 0 AS reasoning_output_known,
            COALESCE(SUM(CASE WHEN ${both} AND run_id IS NOT NULL AND n > 1 THEN i END), 0) AS cache_pair_input,
            COALESCE(SUM(CASE WHEN ${both} AND run_id IS NOT NULL AND n > 1 THEN c END), 0) AS cache_pair_cached,
            0 AS throughput_output_tokens, 0 AS throughput_ms, 0 AS throughput_calls,
            COUNT(CASE WHEN ${both} AND o IS NOT NULL THEN 1 END) AS calls_reported,
            COUNT(*) - COUNT(CASE WHEN ${both} AND o IS NOT NULL THEN 1 END) AS calls_unreported
       FROM calls
      ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""}
      GROUP BY session_id, purpose, provider, model`,
    ...(where.sessionId === undefined ? [] : [where.sessionId]),
    ...params,
  );
}

/** One chat's token usage by purpose and model. */
export function readSessionUsage(
  db: Db,
  sessionId: string,
  providerNames: Record<string, string> = {},
): SessionUsageResponse {
  const rows = sessionRows(db, { sessionId });
  const models = new Map<string, GroupRow[]>();
  for (const row of rows) {
    const key = JSON.stringify([row.provider, row.model]);
    models.set(key, [...(models.get(key) ?? []), row]);
  }
  const byModel = [...models.values()]
    .map((rs) => ({
      provider: rs[0]!.provider,
      providerName: providerDisplayName(providerNames, rs[0]!.provider),
      model: rs[0]!.model,
      usage: totals(rs),
    }))
    .sort((a, b) => (b.usage.tokens.totalProcessed ?? -1) - (a.usage.tokens.totalProcessed ?? -1));
  return {
    sessionId,
    summary: totals(rows),
    byPurpose: USAGE_PURPOSES.flatMap((purpose: UsagePurpose) => {
      const mine = rows.filter((r) => r.purpose === purpose);
      return mine.length ? [{ purpose, usage: totals(mine) }] : [];
    }),
    byModel,
  };
}

/** The chats with the most tokens processed in a period, for chats that still exist. */
export function readTopSessionsUsage(
  db: Db,
  requested: string | undefined,
  now: number,
  range: { from?: string | undefined; to?: string | undefined } = {},
): TopSessionsUsageResponse {
  const win = resolveRequestedWindow(requested, now, range);
  const rows = sessionRows(db, {
    ...(win.from === undefined ? {} : { from: Date.parse(`${win.from}T00:00:00Z`) }),
    to: Date.parse(`${win.to}T00:00:00Z`) + DAY_MS,
  });
  const bySession = new Map<string, GroupRow[]>();
  for (const row of rows) bySession.set(row.session_id, [...(bySession.get(row.session_id) ?? []), row]);
  const sessions = db.all<{ id: string; title: string; agent_id: string }>(
    "SELECT id, title, agent_id FROM sessions WHERE deleted_at IS NULL",
  );
  const known = new Map(sessions.map((s) => [s.id, s]));
  const installedAt = Number(db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'installed_at'")!.value);
  const from = win.from ?? utcDay(installedAt);
  const ranked = [...bySession.entries()]
    .flatMap(([sessionId, rs]) => {
      const session = known.get(sessionId);
      return session ? [{ sessionId, title: session.title, agentId: session.agent_id, usage: totals(rs) }] : [];
    })
    .sort(
      (a, b) =>
        (b.usage.tokens.totalProcessed ?? -1) - (a.usage.tokens.totalProcessed ?? -1) ||
        a.sessionId.localeCompare(b.sessionId),
    )
    .slice(0, TOP_SESSIONS);
  return { period: win.period, timezone: "UTC", from, to: win.to, sessions: ranked };
}
