import { describe, expect, it } from "vitest";
import { newDb, type IMemoryDb } from "pg-mem";
import { applyMigrations, readMigrations, type Migration, type MigrationDb } from "./migrate";

/** pg-mem behind the runner's interface. pg-mem cannot roll back DDL, so a failed
 * batch rebuilds the database from every statement that succeeded before it (real
 * Postgres rolls DDL back). */
function memDb(): MigrationDb {
  let mem: IMemoryDb = newDb();
  const committed: string[] = [];
  return {
    query: async (text) => {
      const rows = mem.public.many(text) as Record<string, unknown>[];
      committed.push(text);
      return rows;
    },
    atomically: async (texts) => {
      try {
        for (const t of texts) mem.public.none(t);
      } catch (err) {
        mem = newDb();
        for (const t of committed) mem.public.none(t);
        throw err;
      }
      committed.push(...texts);
    },
  };
}

const recorded = async (db: MigrationDb) =>
  (await db.query(`SELECT "name" FROM "schema_migrations" ORDER BY "name"`)).map((r) => r.name);

const tableNames = async (db: MigrationDb) =>
  (
    await db.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`,
    )
  ).map((r) => r.table_name);

describe("applyMigrations", () => {
  it("applies every drizzle migration to an empty database in order, then nothing on a second run", async () => {
    const db = memDb();
    const all = readMigrations();
    expect(all.map((m) => m.name)).toEqual(["0000_init.sql", "0001_turn_log.sql"]);

    expect(await applyMigrations(db, all)).toEqual(["0000_init.sql", "0001_turn_log.sql"]);
    expect(await recorded(db)).toEqual(["0000_init.sql", "0001_turn_log.sql"]);
    expect(await tableNames(db)).toEqual(
      expect.arrayContaining(["prompt_texts", "research_runs", "turns", "turns_legacy_v1"]),
    );
    expect(await applyMigrations(db, all)).toEqual([]);
  });

  it("applies only the migrations added since the last run", async () => {
    const db = memDb();
    const [init, turnLog] = readMigrations();
    await applyMigrations(db, [init!]);
    expect(await tableNames(db)).not.toContain("prompt_texts");

    expect(await applyMigrations(db, [init!, turnLog!])).toEqual(["0001_turn_log.sql"]);
    expect(await tableNames(db)).toContain("prompt_texts");
  });

  it("rolls back a failing migration, leaves it unrecorded, and names it in the error", async () => {
    const db = memDb();
    const ok: Migration = { name: "0000_a.sql", sql: `CREATE TABLE "a" ("id" text);` };
    const bad: Migration = {
      name: "0001_b.sql",
      sql: `CREATE TABLE "b" ("id" text); SELECT * FROM "no_such_table";`,
    };

    await expect(applyMigrations(db, [ok, bad])).rejects.toThrow(/Migration 0001_b\.sql failed and was rolled back/);
    expect(await recorded(db)).toEqual(["0000_a.sql"]);
    expect(await tableNames(db)).not.toContain("b");
  });

  it("refuses a database that has tables but no migration record, listing the tables", async () => {
    const db = memDb();
    await db.query(`CREATE TABLE "users" ("id" text);`);
    await expect(applyMigrations(db, readMigrations())).rejects.toThrow(/has tables \(users\) but no record/);
    expect(await recorded(db)).toEqual([]);
  });

  it("refuses a database with a recorded migration this code does not have", async () => {
    const db = memDb();
    const a: Migration = { name: "0000_a.sql", sql: `CREATE TABLE "a" ("id" text);` };
    const b: Migration = { name: "0001_b.sql", sql: `CREATE TABLE "b" ("id" text);` };
    await applyMigrations(db, [a, b]);
    await expect(applyMigrations(db, [a])).rejects.toThrow(/migrations this code does not: 0001_b\.sql/);
  });
});
