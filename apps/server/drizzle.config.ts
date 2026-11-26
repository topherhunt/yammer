import { defineConfig } from "drizzle-kit";

// Migrations live in ./drizzle as hand-written SQL. The server applies them at
// startup (src/db/migrate.ts) and the test harness loads the same files into pg-mem.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dbCredentials: {
    url: process.env.DATABASE_URL ?? "postgres://localhost:5432/yammer",
  },
});
