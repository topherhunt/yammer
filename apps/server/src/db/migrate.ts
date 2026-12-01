// Applies drizzle/*.sql at server startup: each file once, in filename order, each
// in its own transaction, recorded by file name in schema_migrations. Any problem
// stops startup with the file named, rather than surfacing later as a failed turn.

import { readdirSync, readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { SERVER_ROOT } from "../paths";

export interface Migration {
  name: string;
  sql: string;
}

const MIGRATIONS_DIR = new URL("drizzle/", SERVER_ROOT);

export function readMigrations(dir: URL = MIGRATIONS_DIR): Migration[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((name) => ({ name, sql: readFileSync(new URL(name, dir), "utf8") }));
}

/** Apply the migrations not yet recorded; returns the names it applied. */
export function applyMigrations(sqlite: DatabaseSync, migrations: Migration[]): string[] {
  const tables = sqlite
    .prepare(`SELECT "name" FROM sqlite_schema WHERE "type" = 'table' AND "name" NOT LIKE 'sqlite_%'`)
    .all()
    .map((r) => String(r.name));
  if (tables.length > 0 && !tables.includes("schema_migrations")) {
    throw new Error(
      `The database has tables (${tables.join(", ")}) but no record of migrations. ` +
        `Is DATABASE_PATH pointing at another app's database?`,
    );
  }
  sqlite.exec(
    `CREATE TABLE IF NOT EXISTS "schema_migrations" ("name" text PRIMARY KEY NOT NULL, "applied_at" text NOT NULL)`,
  );
  const applied = new Set(
    sqlite.prepare(`SELECT "name" FROM "schema_migrations"`).all().map((r) => String(r.name)),
  );

  const known = new Set(migrations.map((m) => m.name));
  const unknown = [...applied].filter((name) => !known.has(name));
  if (unknown.length > 0) {
    throw new Error(
      `The database has migrations this code does not: ${unknown.join(", ")}. Is this an older checkout?`,
    );
  }

  // Foreign keys are off while migrations run (SQLite's table-rebuild recipe): with
  // them on, rebuilding a referenced table's DROP TABLE would cascade-delete every
  // row that references it. Each migration must still leave every reference valid.
  // The pragma is a no-op inside a transaction, so it is set around the loop.
  const fkOn = (sqlite.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys === 1;
  sqlite.exec("PRAGMA foreign_keys = OFF");
  const ran: string[] = [];
  try {
    for (const m of migrations) {
      if (applied.has(m.name)) continue;
      sqlite.exec("BEGIN");
      try {
        sqlite.exec(m.sql);
        const broken = sqlite.prepare("PRAGMA foreign_key_check").all();
        if (broken.length > 0) throw new Error(`it left ${broken.length} broken foreign key reference(s)`);
        sqlite
          .prepare(`INSERT INTO "schema_migrations" ("name", "applied_at") VALUES (?, ?)`)
          .run(m.name, new Date().toISOString());
        sqlite.exec("COMMIT");
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw new Error(
          `Migration ${m.name} failed and was rolled back: ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }
      ran.push(m.name);
    }
  } finally {
    if (fkOn) sqlite.exec("PRAGMA foreign_keys = ON");
  }
  return ran;
}
