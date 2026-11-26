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
    expect(all.map((m) => m.name)).toEqual(["0000_init.sql"]);

    expect(applyMigrations(sqlite, all)).toEqual(["0000_init.sql"]);
    expect(recorded(sqlite)).toEqual(["0000_init.sql"]);
    expect(tableNames(sqlite)).toEqual([
      "documents",
      "prompt_texts",
      "research_runs",
      "schema_migrations",
      "turns",
      "users",
      "versions",
    ]);
    expect(applyMigrations(sqlite, all)).toEqual([]);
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
