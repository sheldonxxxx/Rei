import { describe, expect, it } from "vitest";
import { applyMigrations, initializeDatabase, MIGRATIONS, type Migration, SCHEMA_VERSION } from "../src/db/schema.ts";
import { openSqliteDb } from "../src/node/sqlite-db.ts";

describe("fresh Rei database", () => {
  it("creates the complete schema once and preserves installation time and data", () => {
    const db = openSqliteDb(":memory:");
    try {
      expect(initializeDatabase(db, () => 1234)).toBe(true);
      expect(db.get("SELECT value FROM meta WHERE key = 'installed_at'")).toEqual({ value: "1234" });
      db.run("INSERT INTO meta VALUES ('test', 'kept')");
      expect(initializeDatabase(db, () => 9999)).toBe(false);
      expect(db.get("SELECT value FROM meta WHERE key = 'test'")).toEqual({ value: "kept" });
      expect(db.all<{ name: string }>("PRAGMA table_info(agents)").map((c) => c.name)).toEqual(
        expect.arrayContaining(["model", "thinking_level"]),
      );
      expect(db.all<{ name: string }>("PRAGMA table_info(sessions)").map((c) => c.name)).toContain("pinned");
      expect(db.get("SELECT name FROM sqlite_master WHERE name = 'library_versions'")).toBeTruthy();
      expect(db.get("SELECT name FROM sqlite_master WHERE name = 'memory_review_jobs'")).toBeTruthy();
      // M12: the queue between "what is searchable changed" and "the search service knows about it".
      expect(db.all<{ name: string }>("PRAGMA table_info(retrieval_outbox)").map((c) => c.name)).toEqual(
        expect.arrayContaining(["entry_id", "point_id", "op", "seq", "attempts", "next_attempt_at", "last_error"]),
      );
      expect(() =>
        db.run("INSERT INTO retrieval_outbox(entry_id,op,seq,queued_at) VALUES (1,'reindex',1,1)"),
      ).toThrow();
      // The object store's ledger (M11): file bytes live in Garage, this is what says which ones are ready or owed a delete.
      expect(db.all<{ name: string }>("PRAGMA table_info(storage_objects)").map((c) => c.name)).toEqual(
        expect.arrayContaining([
          "id",
          "bucket",
          "object_key",
          "content_sha256",
          "state",
          "attempts",
          "next_attempt_at",
        ]),
      );
      expect(
        db.run(
          "INSERT INTO storage_objects(id,bucket,object_key,content_sha256,byte_length,state,created_at) VALUES ('o','rei-files','files/v1/o/aaa','aaa',1,'pending',1)",
        ).changes,
      ).toBe(1);
      expect(() =>
        db.run(
          "INSERT INTO storage_objects(id,bucket,object_key,content_sha256,byte_length,state,created_at) VALUES ('x','rei-files','k','a',1,'gone',1)",
        ),
      ).toThrow();
    } finally {
      db.close();
    }
  });

  // The upgrade policy (docs/versioning.md#database-upgrades): a too-old or a newer database is refused untouched, and the
  // message names the way back instead of suggesting the data be thrown away.
  it.each([
    [1, /schema 1, older than this release upgrades \(18 to 20\).*releases in between.*restore a backup/],
    [5, /schema 5, older than this release upgrades/],
    [9, /schema 9, older than this release upgrades/],
    [10, /schema 10, older than this release upgrades/],
    [11, /schema 11, older/],
    [12, /schema 12, older/],
    [13, /schema 13, older/],
    [14, /schema 14, older/],
    [15, /schema 15, older/],
    [16, /schema 16, older/],
    [17, /schema 17, older than this release upgrades \(18 to 20\)/],
    [21, /written by a newer Rei \(schema 21; this release reads up to 20\).*does not downgrade.*restore the backup/],
    [99, /written by a newer Rei \(schema 99/],
  ])("refuses version %i without migrating or resetting it", (version, message) => {
    const db = openSqliteDb(":memory:");
    try {
      db.exec(
        `CREATE TABLE saved_data(value TEXT);INSERT INTO saved_data VALUES('kept');PRAGMA user_version=${version}`,
      );
      expect(() => initializeDatabase(db)).toThrow(message);
      expect(() => initializeDatabase(db)).toThrow(/docs\/storage\.md#backup-and-recovery.*Nothing was changed/);
      expect(db.get("SELECT value FROM saved_data")).toEqual({ value: "kept" });
      expect(db.get<{ user_version: number }>("PRAGMA user_version")!.user_version).toBe(version);
      expect(db.get("SELECT name FROM sqlite_master WHERE name='agents'")).toBeUndefined();
    } finally {
      db.close();
    }
  });
  it("refuses an unrecognized populated database", () => {
    const db = openSqliteDb(":memory:");
    try {
      db.exec("CREATE TABLE saved_data(value TEXT);INSERT INTO saved_data VALUES('kept')");
      expect(() => initializeDatabase(db)).toThrow(/empty data directory/);
      expect(db.get("SELECT value FROM saved_data")).toEqual({ value: "kept" });
    } finally {
      db.close();
    }
  });
});

describe("Knowledge fresh-schema boundary", () => {
  it("refuses the earlier Knowledge shape without modifying or resetting the database", () => {
    const db = openSqliteDb(":memory:");
    try {
      initializeDatabase(db);
      db.run("INSERT INTO meta VALUES ('preserved', 'yes')");
      db.exec("ALTER TABLE knowledge_pages DROP COLUMN metadata_json");
      expect(() => initializeDatabase(db)).toThrow(/earlier Knowledge schema.*No automatic migration or reset/);
      expect(db.get("SELECT value FROM meta WHERE key = 'preserved'")).toEqual({ value: "yes" });
      expect(
        db.all<{ name: string }>("PRAGMA table_info(knowledge_pages)").some((c) => c.name === "metadata_json"),
      ).toBe(false);
    } finally {
      db.close();
    }
  });
});

describe("trigger visibility column backfill", () => {
  it("adds hide_in_list to existing triggers and sessions based on report setting", () => {
    const db = openSqliteDb(":memory:");
    try {
      initializeDatabase(db);
      db.exec("ALTER TABLE triggers DROP COLUMN hide_in_list");
      db.exec("ALTER TABLE sessions DROP COLUMN hide_in_list");
      // A database from a release before numbered schema steps has no step table.
      db.exec("DROP TABLE schema_migrations");
      db.run(
        `INSERT INTO triggers (id, agent_id, name, schedule_json, start_kind, action_json, landing, report, lateness_minutes, profile, status, created_at, updated_at)
         VALUES ('t_never', 'a1', 'Daily', '{}', 'schedule', '{}', 'new', 'never', 120, 'standard', 'active', 1, 1),
                ('t_change', 'a1', 'Check', '{}', 'schedule', '{}', 'new', 'on_change', 120, 'standard', 'active', 1, 1),
                ('t_always', 'a1', 'Pulse', '{}', 'schedule', '{}', 'new', 'always', 120, 'standard', 'active', 1, 1)`,
      );
      db.run(
        `INSERT INTO sessions (id, agent_id, tree_id, origin, title, status, created_at, updated_at, trigger_id)
         VALUES ('s_never', 'a1', 'tr1', 'trigger', 'Daily', 'completed', 1, 1, 't_never'),
                ('s_change', 'a1', 'tr2', 'trigger', 'Check', 'completed', 1, 1, 't_change'),
                ('s_always', 'a1', 'tr3', 'trigger', 'Pulse', 'completed', 1, 1, 't_always'),
                ('s_orphan', 'a1', 'tr4', 'trigger', 'Deleted', 'completed', 1, 1, NULL),
                ('s_user', 'a1', 'tr5', 'user', 'Chat', 'idle', 1, 1, NULL)`,
      );
      expect(initializeDatabase(db)).toBe(false);
      expect(db.all<{ id: string; hide_in_list: number }>("SELECT id, hide_in_list FROM triggers ORDER BY id")).toEqual(
        [
          { id: "t_always", hide_in_list: 1 },
          { id: "t_change", hide_in_list: 1 },
          { id: "t_never", hide_in_list: 0 },
        ],
      );
      expect(db.all<{ id: string; hide_in_list: number }>("SELECT id, hide_in_list FROM sessions ORDER BY id")).toEqual(
        [
          { id: "s_always", hide_in_list: 1 },
          { id: "s_change", hide_in_list: 1 },
          { id: "s_never", hide_in_list: 0 },
          { id: "s_orphan", hide_in_list: 1 },
          { id: "s_user", hide_in_list: 0 },
        ],
      );
    } finally {
      db.close();
    }
  });
});

describe("numbered schema steps", () => {
  const step = (id: number, sql: string): Migration => ({ id, name: `step ${id}`, up: (db) => db.exec(sql) });

  it("records every step on a fresh install and runs none again", () => {
    const db = openSqliteDb(":memory:");
    try {
      initializeDatabase(db, () => 5);
      expect(db.all("SELECT id, applied_at FROM schema_migrations ORDER BY id")).toEqual(
        MIGRATIONS.map((m) => ({ id: m.id, applied_at: 5 })),
      );
      expect(applyMigrations(db, MIGRATIONS, () => 6)).toEqual([]);
      expect(db.get("PRAGMA user_version")).toEqual({ user_version: SCHEMA_VERSION });
    } finally {
      db.close();
    }
  });

  it("gives a version 20 database without the step table step 1 once, keeping its version", () => {
    const db = openSqliteDb(":memory:");
    try {
      initializeDatabase(db, () => 1);
      db.exec("DROP TABLE schema_migrations");
      expect(initializeDatabase(db, () => 2)).toBe(false);
      expect(db.all("SELECT id, applied_at FROM schema_migrations ORDER BY id")).toEqual(
        MIGRATIONS.map((m) => ({ id: m.id, applied_at: 2 })),
      );
      expect(db.get("PRAGMA user_version")).toEqual({ user_version: 20 });
    } finally {
      db.close();
    }
  });

  it('turns a stored delegation "off" into "own" and leaves other capabilities alone', () => {
    const db = openSqliteDb(":memory:");
    try {
      initializeDatabase(db, () => 1);
      const id = "agt_test";
      db.run("INSERT INTO agents (id, name, avatar, created_at) VALUES (?, 'A', 'a', 1)", id);
      db.run(
        "UPDATE agents SET capabilities_json = ? WHERE id = ?",
        JSON.stringify({ delegation: "off", web: false }),
        id,
      );
      db.run("DELETE FROM schema_migrations WHERE id = 2");
      initializeDatabase(db, () => 2);
      const row = db.get<{ capabilities_json: string }>("SELECT capabilities_json FROM agents WHERE id = ?", id)!;
      expect(JSON.parse(row.capabilities_json)).toEqual({ delegation: "own", web: false });
    } finally {
      db.close();
    }
  });

  it("finds which steps use a trace file through an index, also in a database that had none", () => {
    const db = openSqliteDb(":memory:");
    try {
      initializeDatabase(db, () => 1);
      db.exec("DROP INDEX steps_payload_blob; DROP INDEX steps_response_blob; DROP INDEX step_images_blob");
      db.run("DELETE FROM schema_migrations WHERE id = 4");
      expect(initializeDatabase(db, () => 2)).toBe(false);
      const plan = (sql: string, ...params: string[]) =>
        db
          .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params)
          .map((row) => row.detail)
          .join("\n");
      // The two questions deleting a chat asks for every trace file it used (AppStore.purgeSessions).
      const steps = plan("SELECT 1 AS x FROM steps WHERE payload_blob = ? OR response_blob = ? LIMIT 1", "a", "a");
      expect(steps).toContain("steps_payload_blob");
      expect(steps).toContain("steps_response_blob");
      expect(steps).not.toContain("SCAN");
      const images = plan("SELECT 1 AS x FROM step_images WHERE blob = ? LIMIT 1", "a");
      expect(images).toContain("step_images_blob");
      expect(images).not.toContain("SCAN");
    } finally {
      db.close();
    }
  });

  it("runs only the steps a database has not had, in order, and leaves a newer release's steps alone", () => {
    const db = openSqliteDb(":memory:");
    try {
      db.exec("CREATE TABLE t (a INTEGER)");
      expect(applyMigrations(db, [step(1, "ALTER TABLE t ADD COLUMN b INTEGER")], () => 1)).toEqual([1]);
      db.run("INSERT INTO schema_migrations (id, name, applied_at) VALUES (3, 'from a newer release', 1)");
      const steps = [
        step(1, "ALTER TABLE t ADD COLUMN b INTEGER"),
        step(2, "ALTER TABLE t ADD COLUMN c INTEGER"),
        step(3, "ALTER TABLE t ADD COLUMN d INTEGER"),
      ];
      expect(applyMigrations(db, steps, () => 2)).toEqual([2]);
      expect(db.all<{ name: string }>("PRAGMA table_info(t)").map((c) => c.name)).toEqual(["a", "b", "c"]);
    } finally {
      db.close();
    }
  });

  it("refuses misnumbered steps and records nothing when a step fails", () => {
    const db = openSqliteDb(":memory:");
    try {
      expect(() => applyMigrations(db, [step(2, "SELECT 1")], () => 1)).toThrow(/numbered 2, not 1/);
      db.exec("CREATE TABLE t (a INTEGER)");
      expect(() =>
        db.transaction(() =>
          applyMigrations(db, [step(1, "ALTER TABLE t ADD COLUMN b INTEGER"), step(2, "NOT SQL")], () => 1),
        ),
      ).toThrow();
      expect(db.all<{ name: string }>("PRAGMA table_info(t)").map((c) => c.name)).toEqual(["a"]);
      expect(db.get("SELECT name FROM sqlite_master WHERE name = 'schema_migrations'")).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("adds takeovers.device_id when migration 7 runs on an existing database", () => {
    const db = openSqliteDb(":memory:");
    try {
      initializeDatabase(db, () => 1);
      db.exec("ALTER TABLE takeovers DROP COLUMN device_id");
      db.run("DELETE FROM schema_migrations WHERE id = 7");
      expect(initializeDatabase(db, () => 2)).toBe(false);
      expect(db.all<{ name: string }>("PRAGMA table_info(takeovers)").map((c) => c.name)).toContain("device_id");
    } finally {
      db.close();
    }
  });
});
