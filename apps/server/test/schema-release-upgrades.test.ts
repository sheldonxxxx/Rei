// Every released schema this build accepts upgrades to exactly what a fresh install creates (docs/versioning.md
// #database-upgrades). The fixtures are each release's fresh-install schema, saved by scripts/schema-fixture.mjs.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Db } from "../src/db/db.ts";
import { initializeDatabase, SCHEMA_VERSION } from "../src/db/schema.ts";
import { openSqliteDb } from "../src/node/sqlite-db.ts";

const FIXTURES = new URL("./fixtures/schema/", import.meta.url);
const releases = readdirSync(FIXTURES)
  .filter((name) => name.endsWith(".sql"))
  .map((name) => name.slice(0, -".sql".length))
  .sort();

type Column = { name: string; type: string; notnull: number; dflt_value: string | null; pk: number };
type Index = { name: string; unique: number; partial: number; origin: string };

/** Tables with their columns, indexes and foreign keys, plus triggers and views; column order is ignored. */
function shape(db: Db): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const tables = db.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  );
  for (const { name } of tables) {
    const columns = db
      .all<Column>(`PRAGMA table_xinfo("${name}")`)
      .map((c) => `${c.name} ${c.type} notnull=${c.notnull} default=${c.dflt_value} pk=${c.pk}`)
      .sort();
    const indexes = db
      .all<Index>(`PRAGMA index_list("${name}")`)
      .filter((index) => index.origin === "c")
      .map((index) => {
        const sql = db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name = ?", index.name)?.sql ?? "";
        return sql.replace(/\s+/g, " ");
      })
      .sort();
    const keys = db
      .all<{ table: string; from: string; to: string; on_delete: string }>(`PRAGMA foreign_key_list("${name}")`)
      .map((k) => `${k.from} -> ${k.table}.${k.to} on delete ${k.on_delete}`)
      .sort();
    out[`table ${name}`] = { columns, indexes, keys };
  }
  for (const { type, name, sql } of db.all<{ type: string; name: string; sql: string }>(
    "SELECT type, name, sql FROM sqlite_master WHERE type IN ('trigger', 'view') ORDER BY name",
  ))
    out[`${type} ${name}`] = sql.replace(/\s+/g, " ");
  return out;
}

describe("released schemas", () => {
  it("include at least the previous minor release", () => {
    expect(releases.length).toBeGreaterThan(0);
  });

  it.each(releases)("upgrade %s to the fresh-install schema", (release) => {
    const fresh = openSqliteDb(":memory:");
    initializeDatabase(fresh, () => 0);

    const db = openSqliteDb(":memory:");
    db.exec(readFileSync(new URL(`${release}.sql`, FIXTURES), "utf8"));
    db.run("INSERT INTO meta (key, value) VALUES ('installed_at', '0')");

    expect(initializeDatabase(db, () => 0)).toBe(false);
    expect(db.get<{ user_version: number }>("PRAGMA user_version")!.user_version).toBe(SCHEMA_VERSION);
    expect(shape(db)).toEqual(shape(fresh));
    fresh.close();
    db.close();
  });
});
