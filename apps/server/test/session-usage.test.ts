import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { initializeDatabase } from "../src/db/schema.ts";
import { openSqliteDb } from "../src/node/sqlite-db.ts";
import { readSessionUsage, readTopSessionsUsage } from "../src/usage/sessions.ts";

const day = Date.parse("2026-11-10T12:00:00Z");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "rei-session-usage-"));
  dirs.push(dir);
  const db = openSqliteDb(join(dir, "app.sqlite"));
  initializeDatabase(db, () => Date.parse("2026-11-01T00:00:00Z"));
  let n = 0;
  const session = (id: string, title = id, deleted = false) =>
    db.run(
      "INSERT INTO sessions (id, agent_id, tree_id, origin, title, status, created_at, updated_at, deleted_at) VALUES (?, 'main', ?, 'web', ?, 'idle', 1, 1, ?)",
      id,
      id,
      title,
      deleted ? 2 : null,
    );
  const call = (
    sessionId: string,
    runId: string | null,
    tokens: { input: number | null; cached: number | null; output: number | null },
    opts: { purpose?: string; model?: string; at?: number } = {},
  ) => {
    n += 1;
    db.run(
      `INSERT INTO steps (id, run_id, session_id, type, provider, model, status, started_at, usage_purpose,
         usage_accounted_at, context_input, context_cached, context_output)
       VALUES (?, ?, ?, 'model', 'openai', ?, 'ok', ?, ?, ?, ?, ?, ?)`,
      `st${n}`,
      runId,
      sessionId,
      opts.model ?? "gpt-test",
      n,
      opts.purpose ?? "chat",
      opts.at ?? day,
      tokens.input,
      tokens.cached,
      tokens.output,
    );
  };
  return { db, session, call };
}

describe("session usage", () => {
  it("breaks one session down by purpose and model, skipping each run's first call in cache hit", () => {
    const f = fixture();
    f.session("a");
    f.call("a", "r1", { input: 1000, cached: 0, output: 100 });
    f.call("a", "r1", { input: 1200, cached: 900, output: 50 });
    f.call("a", "r2", { input: 500, cached: 100, output: 10 }, { model: "other" });
    f.call("a", null, { input: 40, cached: 0, output: 5 }, { purpose: "title" });
    f.call("a", "r3", { input: null, cached: null, output: null });

    const usage = readSessionUsage(f.db, "a", { openai: "OpenAI" });
    expect(usage.summary.tokens).toMatchObject({
      inputTotal: 2740,
      inputCached: 1000,
      inputUncached: 1740,
      outputTotal: 165,
      totalProcessed: 2905,
      reasoningOutput: null,
    });
    expect(usage.summary.modelCalls).toBe(5);
    expect(usage.summary.callsUnreported).toBe(1);
    // Only the second call of r1 pairs: 900 of 1200.
    expect(usage.summary.cacheHitPercent).toBeCloseTo(75);
    expect(usage.byPurpose.map((p) => [p.purpose, p.usage.modelCalls])).toEqual([
      ["chat", 4],
      ["title", 1],
    ]);
    expect(usage.byModel.map((m) => [m.providerName, m.model, m.usage.tokens.totalProcessed])).toEqual([
      ["OpenAI", "gpt-test", 2395],
      ["OpenAI", "other", 510],
    ]);
  });

  it("is empty for a session with no calls", () => {
    const f = fixture();
    f.session("a");
    const usage = readSessionUsage(f.db, "a");
    expect(usage.summary.modelCalls).toBe(0);
    expect(usage.summary.tokens.inputTotal).toBe(0);
    expect(usage.byModel).toEqual([]);
  });

  it("ranks the top sessions in a period and leaves out deleted chats", () => {
    const f = fixture();
    f.session("small", "Small chat");
    f.session("big", "Big chat");
    f.session("gone", "Deleted chat", true);
    f.session("old", "Old chat");
    f.call("small", "r1", { input: 100, cached: 0, output: 10 });
    f.call("big", "r2", { input: 9000, cached: 8000, output: 500 });
    f.call("gone", "r3", { input: 99999, cached: 0, output: 1 });
    f.call("old", "r4", { input: 7777, cached: 0, output: 7 }, { at: Date.parse("2026-09-01T00:00:00Z") });

    const top = readTopSessionsUsage(f.db, "7d", Date.parse("2026-11-12T00:00:00Z"));
    expect(top.from).toBe("2026-11-06");
    expect(top.to).toBe("2026-11-12");
    expect(top.sessions.map((s) => [s.sessionId, s.title, s.usage.tokens.totalProcessed])).toEqual([
      ["big", "Big chat", 9500],
      ["small", "Small chat", 110],
    ]);

    const all = readTopSessionsUsage(f.db, "all", Date.parse("2026-11-12T00:00:00Z"));
    expect(all.sessions.map((s) => s.sessionId)).toEqual(["big", "old", "small"]);
  });

  it("lists at most ten sessions", () => {
    const f = fixture();
    for (let i = 0; i < 12; i++) {
      f.session(`s${i}`);
      f.call(`s${i}`, `r${i}`, { input: 100 + i, cached: 0, output: 1 });
    }
    const top = readTopSessionsUsage(f.db, "30d", Date.parse("2026-11-12T00:00:00Z"));
    expect(top.sessions).toHaveLength(10);
    expect(top.sessions[0]?.sessionId).toBe("s11");
  });
});
