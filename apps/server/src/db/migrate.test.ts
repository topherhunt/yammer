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
    const names = ["0000_init.sql", "0001_turn_lookups.sql", "0002_turn_clock.sql", "0003_web_pages.sql", "0004_turn_created_idx.sql", "0005_user_session_version.sql", "0006_password_login.sql", "0007_feedback.sql"];
    expect(all.map((m) => m.name)).toEqual(names);

    expect(applyMigrations(sqlite, all)).toEqual(names);
    expect(recorded(sqlite)).toEqual(names);
    expect(tableNames(sqlite)).toEqual([
      "documents",
      "feedback",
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

  it("keeps every account and the documents that reference it when 0006 rebuilds users, and lets an account have no Google sub", () => {
    const sqlite = openSqlite(":memory:");
    const all = readMigrations();
    applyMigrations(sqlite, all.slice(0, 6));
    sqlite.exec(`INSERT INTO "users" ("id", "google_sub", "email", "name", "created_at", "settings", "session_version") VALUES ('u', 'g', 'e@x.com', 'n', 'c', '{}', 3)`);
    sqlite.exec(
      `INSERT INTO "documents" ("id", "user_id", "name", "created_at", "updated_at", "current_version_id", "undo_stack", "undo_cursor") VALUES ('d', 'u', 'Doc', 'c', 'c', NULL, '[]', 0)`,
    );

    expect(applyMigrations(sqlite, all.slice(0, 7))).toEqual(["0006_password_login.sql"]);
    expect(sqlite.prepare(`SELECT "id", "google_sub", "password_hash", "session_version" FROM "users"`).all()).toEqual([
      { id: "u", google_sub: "g", password_hash: null, session_version: 3 },
    ]);
    expect(sqlite.prepare(`SELECT "id", "user_id" FROM "documents"`).all()).toEqual([{ id: "d", user_id: "u" }]);
    expect(sqlite.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    // The documents FK still points at users: deleting the account cascades.
    sqlite.exec(`DELETE FROM "users" WHERE "id" = 'u'`);
    expect(sqlite.prepare(`SELECT count(*) AS n FROM "documents"`).get()).toEqual({ n: 0 });

    const insertPasswordUser = `INSERT INTO "users" ("id", "password_hash", "email", "name", "created_at", "settings") VALUES (?, 'h', ?, 'n', 'c', '{}')`;
    sqlite.prepare(insertPasswordUser).run("p1", "Pat@x.com");
    expect(() => sqlite.prepare(insertPasswordUser).run("p2", "pat@X.com")).toThrow(/UNIQUE/);
    expect(() =>
      sqlite.exec(`INSERT INTO "users" ("id", "email", "name", "created_at", "settings") VALUES ('none', 'z@x.com', 'n', 'c', '{}')`),
    ).toThrow(/CHECK/);
  });

  it("rolls back a migration that leaves a broken foreign key reference", () => {
    const sqlite = openSqlite(":memory:");
    const all = readMigrations();
    applyMigrations(sqlite, all);
    const orphan: Migration = {
      name: "0099_orphan.sql",
      sql: `INSERT INTO "documents" ("id", "user_id", "name", "created_at", "updated_at", "current_version_id", "undo_stack", "undo_cursor") VALUES ('d', 'nobody', 'Doc', 'c', 'c', NULL, '[]', 0);`,
    };
    expect(() => applyMigrations(sqlite, [...all, orphan])).toThrow(/0099_orphan\.sql failed.*broken foreign key/);
    expect(sqlite.prepare(`SELECT count(*) AS n FROM "documents"`).get()).toEqual({ n: 0 });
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
