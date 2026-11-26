// The app's SQLite database: node:sqlite (built into Node, no native dependency),
// one connection per process, driven through drizzle's sqlite-proxy driver.

import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { drizzle, type SqliteRemoteDatabase } from "drizzle-orm/sqlite-proxy";
import { schema } from "./schema";

// Not a static import: Vitest 2's module runner strips the "node:" prefix, and
// "sqlite" without it is not a module.
const { DatabaseSync: Sqlite } = process.getBuiltinModule("node:sqlite");

export type Database = SqliteRemoteDatabase<typeof schema>;

/** Open (creating if needed) the database file. Foreign keys are off in SQLite
 * unless switched on per connection. */
export function openSqlite(file: string): DatabaseSync {
  if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
  const sqlite = new Sqlite(file);
  sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
  return sqlite;
}

/**
 * Drizzle over one connection. A transaction's statements arrive one await at a
 * time, so another request's statement could otherwise land inside an open
 * transaction and be committed or rolled back with it. Statements outside a
 * transaction therefore queue behind it, and transactions queue behind each other.
 */
export function drizzleOver(sqlite: DatabaseSync): Database {
  const inTransaction = new AsyncLocalStorage<true>();
  let queue: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const result = queue.then(fn);
    queue = result.catch(() => undefined);
    return result;
  };

  const execute = (text: string, params: unknown[], method: "run" | "all" | "values" | "get") => {
    const stmt = sqlite.prepare(text);
    const args = params as SQLInputValue[];
    if (method === "run") {
      stmt.run(...args);
      return { rows: [] };
    }
    // Drizzle maps positional rows; for "get" it takes the one row (or undefined) as `rows`.
    stmt.setReturnArrays(true);
    const rows: unknown = method === "get" ? stmt.get(...args) : stmt.all(...args);
    return { rows: rows as unknown[] };
  };

  const db = drizzle(
    async (text, params, method) =>
      inTransaction.getStore()
        ? execute(text, params, method)
        : exclusive(async () => execute(text, params, method)),
    { schema },
  );
  const transaction = db.transaction.bind(db);
  db.transaction = ((cb, config) =>
    exclusive(() => inTransaction.run(true, () => transaction(cb, config)))) as typeof db.transaction;
  return db;
}
