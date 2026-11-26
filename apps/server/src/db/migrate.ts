// Applies drizzle/*.sql at server startup: each file once, in filename order, each
// in its own transaction, recorded by file name in schema_migrations. Any problem
// stops startup with the file named, rather than surfacing later as a failed turn.

import { readdirSync, readFileSync } from "node:fs";
import type postgres from "postgres";

export interface Migration {
  name: string;
  sql: string;
}

/** The database operations the runner needs, so tests can drive pg-mem. */
export interface MigrationDb {
  query(text: string): Promise<Record<string, unknown>[]>;
  /** Run the statements in order, all or nothing. */
  atomically(texts: string[]): Promise<void>;
}

/** postgres.js: a parameterless unsafe() uses the simple protocol, so one call
 * runs a whole multi-statement file. */
export function postgresMigrationDb(sql: postgres.Sql): MigrationDb {
  return {
    query: async (text) => [...(await sql.unsafe(text))],
    atomically: async (texts) => {
      await sql.begin(async (tx) => {
        for (const t of texts) await tx.unsafe(t);
      });
    },
  };
}

const MIGRATIONS_DIR = new URL("../../drizzle/", import.meta.url);

export function readMigrations(dir: URL = MIGRATIONS_DIR): Migration[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((name) => ({ name, sql: readFileSync(new URL(name, dir), "utf8") }));
}

const literal = (s: string): string => `'${s.replace(/'/g, "''")}'`;

/** Apply the migrations not yet recorded; returns the names it applied. */
export async function applyMigrations(db: MigrationDb, migrations: Migration[]): Promise<string[]> {
  const tables = (
    await db.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`)
  ).map((r) => String(r.table_name));
  if (!tables.includes("schema_migrations")) {
    await db.query(
      `CREATE TABLE "schema_migrations" ("name" text PRIMARY KEY NOT NULL, "applied_at" text NOT NULL)`,
    );
  }
  const applied = new Set(
    (await db.query(`SELECT "name" FROM "schema_migrations"`)).map((r) => String(r.name)),
  );

  if (applied.size === 0) {
    // Tables but no record: which migrations already ran is unknown, and
    // re-running one against tables it created would fail halfway or worse.
    const others = tables.filter((t) => t !== "schema_migrations");
    if (others.length > 0) {
      throw new Error(
        `The database has tables (${others.join(", ")}) but no record of which migrations made them. ` +
          `Record each drizzle/*.sql file it already has, then restart: ` +
          `INSERT INTO schema_migrations (name, applied_at) VALUES ('<file>.sql', now()::text);`,
      );
    }
  }

  const known = new Set(migrations.map((m) => m.name));
  const unknown = [...applied].filter((name) => !known.has(name));
  if (unknown.length > 0) {
    throw new Error(
      `The database has migrations this code does not: ${unknown.join(", ")}. Is this an older checkout?`,
    );
  }

  const ran: string[] = [];
  for (const m of migrations) {
    if (applied.has(m.name)) continue;
    try {
      await db.atomically([
        m.sql,
        `INSERT INTO "schema_migrations" ("name", "applied_at") VALUES (${literal(m.name)}, ${literal(new Date().toISOString())})`,
      ]);
    } catch (err) {
      throw new Error(
        `Migration ${m.name} failed and was rolled back: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    ran.push(m.name);
  }
  return ran;
}
