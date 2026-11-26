import { defineConfig } from "drizzle-kit";

// Migrations live in ./drizzle as hand-written SQL. The server applies them at
// startup (src/db/migrate.ts) and the test harness applies the same files.
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dbCredentials: {
    url: process.env.DATABASE_PATH ?? "./data/yammer.db",
  },
});
