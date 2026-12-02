import { DatabaseSync } from "node:sqlite";

// Usage: node read-feedback.mjs <db path> [feedback id]
// Without an id, lists the 20 newest reports; with one, prints that report and its session log, if any.
const [dbPath, id] = process.argv.slice(2);
if (!dbPath) throw new Error("Usage: node read-feedback.mjs <db> [feedback id]");

const db = new DatabaseSync(dbPath, { readOnly: true });
const query = `SELECT f."id", f."created_at", u."email", f."message", f."session_log" FROM "feedback" f JOIN "users" u ON u."id" = f."user_id"`;

if (id) {
  const row = db.prepare(`${query} WHERE f."id" = ?`).get(id);
  if (!row) throw new Error(`No feedback with id ${id}`);
  console.log(`${row.created_at}  ${row.email}  ${row.id}\n\n${row.message}\n`);
  console.log(row.session_log === null ? "(no session log)" : JSON.stringify(JSON.parse(row.session_log), null, 2));
} else {
  const rows = db.prepare(`${query} ORDER BY f."created_at" DESC LIMIT 20`).all();
  if (rows.length === 0) console.log("No feedback yet.");
  for (const row of rows) {
    console.log(`${row.created_at}  ${row.email}  ${row.id}${row.session_log === null ? "" : "  [session log]"}\n  ${row.message.replaceAll("\n", "\n  ")}\n`);
  }
}
db.close();
