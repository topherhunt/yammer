import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SERVER_ROOT } from "./paths";
import { applyMigrations, readMigrations } from "./db/migrate";
import { openSqlite } from "./db/sqlite";

const SCRIPT = fileURLToPath(new URL("scripts/read-feedback.mjs", SERVER_ROOT));
let tmp: string;

function dbWithFeedback(): string {
  tmp = mkdtempSync(path.join(tmpdir(), "yammer-feedback-"));
  const file = path.join(tmp, "app.db");
  const sqlite = openSqlite(file);
  applyMigrations(sqlite, readMigrations());
  sqlite.exec(`INSERT INTO "users" ("id", "google_sub", "email", "name", "created_at", "settings") VALUES ('u1', 'sub-1', 'pat@example.com', 'Pat', '2026-12-01T00:00:00.000Z', '{}')`);
  sqlite.exec(`INSERT INTO "feedback" VALUES ('f1', 'u1', 'Older report', NULL, '2026-12-01T09:00:00.000Z')`);
  sqlite.exec(`INSERT INTO "feedback" VALUES ('f2', 'u1', 'The mic cuts me off.', '{"format":"yammer-diagnostics/3"}', '2026-12-02T09:00:00.000Z')`);
  sqlite.close();
  return file;
}

const run = (...args: string[]) => execFileSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe("scripts/read-feedback.mjs", () => {
  it("lists reports newest first with the sender and whether a log came with it", () => {
    const out = run(dbWithFeedback());
    expect(out.indexOf("The mic cuts me off.")).toBeLessThan(out.indexOf("Older report"));
    expect(out).toContain("pat@example.com  f2  [session log]");
    expect(out).toContain("pat@example.com  f1\n");
  });

  it("prints one report's message and its session log, by id", () => {
    const out = run(dbWithFeedback(), "f2");
    expect(out).toContain("The mic cuts me off.");
    expect(out).toContain('"format": "yammer-diagnostics/3"');
    expect(out).not.toContain("Older report");
  });

  it("fails loudly for an unknown id", () => {
    expect(() => run(dbWithFeedback(), "nope")).toThrow(/No feedback with id nope/);
  });
});
