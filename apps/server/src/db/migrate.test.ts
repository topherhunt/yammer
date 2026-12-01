import { describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { applyMigrations, readMigrations, type Migration } from "./migrate";
import { openSqlite } from "./sqlite";

const recorded = (sqlite: DatabaseSync) =>
  sqlite.prepare(`SELECT "name" FROM "schema_migrations" ORDER BY "name"`).all().map((r) => r.name);

const tableNames = (sqlite: DatabaseSync) =>
  sqlite.prepare(`SELECT "name" FROM sqlite_schema WHERE "type" = 'table' ORDER BY "name"`).all().map((r) => r.name);

const a: Migration = { name: "0000_a.sql", sql: `CREATE TABLE "a" ("id" text);` };
const b: Migration = { name: "0001_b.sql", sql: `CREATE TABLE "b" ("id" text);` };

describe("applyMigrations", () => {
  it("applies the real migrations to an empty database, then nothing on a second run", () => {
    const sqlite = openSqlite(":memory:");
    const all = readMigrations();
    const names = ["0000_init.sql", "0001_turn_lookups.sql", "0002_turn_clock.sql", "0003_web_pages.sql", "0004_turn_created_idx.sql", "0005_user_session_version.sql"];
    expect(all.map((m) => m.name)).toEqual(names);

    expect(applyMigrations(sqlite, all)).toEqual(names);
    expect(recorded(sqlite)).toEqual(names);
    expect(tableNames(sqlite)).toEqual([
      "documents",
      "prompt_texts",
      "schema_migrations",
      "turns",
      "users",
      "versions",
      "web_pages",
    ]);
    expect(applyMigrations(sqlite, all)).toEqual([]);
  });

  it("gives turns logged before 0001 an empty lookups list", () => {
    const sqlite = openSqlite(":memory:");
    const [init, lookups] = readMigrations();
    applyMigrations(sqlite, [init!]);
    sqlite.exec(`INSERT INTO "users" ("id", "google_sub", "email", "name", "created_at", "settings") VALUES ('u', 'g', 'e', 'n', 'c', '{}')`);
    sqlite.exec(
      `INSERT INTO "turns" ("id", "user_id", "session_id", "created_at", "transcript", "context", "chat_keep", "chat_added", "system_prompt_hash", "envelope_schema_hash", "user_message_hash", "llm_model") VALUES ('t', 'u', 's', 'c', 'hi', '{}', 0, '[]', 'h', 'h', 'h', 'm')`,
    );
    applyMigrations(sqlite, [init!, lookups!]);
    expect(sqlite.prepare(`SELECT "lookups" FROM "turns"`).get()).toEqual({ lookups: "[]" });
  });

  it("gives turns logged before 0002 a UTC clock at the moment they were logged, keeping the rest of their context", () => {
    const sqlite = openSqlite(":memory:");
    const [init, lookups, clock] = readMigrations();
    applyMigrations(sqlite, [init!, lookups!]);
    sqlite.exec(`INSERT INTO "users" ("id", "google_sub", "email", "name", "created_at", "settings") VALUES ('u', 'g', 'e', 'n', 'c', '{}')`);
    sqlite.exec(
      `INSERT INTO "turns" ("id", "user_id", "session_id", "created_at", "transcript", "context", "chat_keep", "chat_added", "system_prompt_hash", "envelope_schema_hash", "user_message_hash", "llm_model") VALUES ('t', 'u', 's', '2026-07-20T14:00:00.000Z', 'hi', '{"listening":"listening"}', 0, '[]', 'h', 'h', 'h', 'm')`,
    );
    applyMigrations(sqlite, [init!, lookups!, clock!]);
    const { context } = sqlite.prepare(`SELECT "context" FROM "turns"`).get() as { context: string };
    expect(JSON.parse(context)).toEqual({
      listening: "listening",
      clock: { now: "2026-07-20T14:00:00.000Z", timeZone: "UTC" },
    });
  });

  it("drops the research log, research runs included, and keeps one web page per user and URL", () => {
    const sqlite = openSqlite(":memory:");
    const all = readMigrations();
    applyMigrations(sqlite, all.slice(0, 3));
    sqlite.exec(`INSERT INTO "users" ("id", "google_sub", "email", "name", "created_at", "settings") VALUES ('u', 'g', 'e', 'n', 'c', '{}')`);
    sqlite.exec(
      `INSERT INTO "research_runs" ("id", "user_id", "session_id", "created_at", "queries", "trace") VALUES ('r', 'u', 's', 'c', '[]', '{}')`,
    );
    applyMigrations(sqlite, all);
    expect(tableNames(sqlite)).not.toContain("research_runs");

    const insertPage = `INSERT INTO "web_pages" ("id", "user_id", "url", "title", "content", "fetched_at") VALUES (?, 'u', 'https://x.test', 't', 'c', 'f')`;
    sqlite.prepare(insertPage).run("p1");
    expect(() => sqlite.prepare(insertPage).run("p2")).toThrow(/UNIQUE/);
  });

  it("applies only the migrations added since the last run", () => {
    const sqlite = openSqlite(":memory:");
    applyMigrations(sqlite, [a]);
    expect(tableNames(sqlite)).not.toContain("b");

    expect(applyMigrations(sqlite, [a, b])).toEqual(["0001_b.sql"]);
    expect(tableNames(sqlite)).toContain("b");
  });

  it("rolls back a failing migration, leaves it unrecorded, and names it in the error", () => {
    const sqlite = openSqlite(":memory:");
    const bad: Migration = {
      name: "0001_bad.sql",
      sql: `CREATE TABLE "half" ("id" text); SELECT * FROM "no_such_table";`,
    };

    expect(() => applyMigrations(sqlite, [a, bad])).toThrow(/Migration 0001_bad\.sql failed and was rolled back/);
    expect(recorded(sqlite)).toEqual(["0000_a.sql"]);
    expect(tableNames(sqlite)).not.toContain("half");
  });

  it("refuses a database that has tables but no migration record, listing the tables", () => {
    const sqlite = openSqlite(":memory:");
    sqlite.exec(`CREATE TABLE "users" ("id" text);`);
    expect(() => applyMigrations(sqlite, readMigrations())).toThrow(/has tables \(users\) but no record/);
    expect(tableNames(sqlite)).toEqual(["users"]);
  });

  it("refuses a database with a recorded migration this code does not have", () => {
    const sqlite = openSqlite(":memory:");
    applyMigrations(sqlite, [a, b]);
    expect(() => applyMigrations(sqlite, [a])).toThrow(/migrations this code does not: 0001_b\.sql/);
  });
});
