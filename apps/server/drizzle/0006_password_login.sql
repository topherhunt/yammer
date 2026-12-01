-- Accounts can sign in with Google, an email + password, or both. SQLite cannot drop
-- NOT NULL in place, so the table is rebuilt (foreign keys are off during migrations,
-- so documents and turns keep their rows and their references to the same ids).
CREATE TABLE "users_new" (
  "id" text PRIMARY KEY NOT NULL,
  "google_sub" text UNIQUE,
  "password_hash" text,
  "email" text NOT NULL,
  "name" text NOT NULL,
  "created_at" text NOT NULL,
  "settings" text NOT NULL,
  "session_version" integer NOT NULL DEFAULT 0,
  CHECK ("google_sub" IS NOT NULL OR "password_hash" IS NOT NULL)
);
INSERT INTO "users_new" ("id", "google_sub", "email", "name", "created_at", "settings", "session_version")
  SELECT "id", "google_sub", "email", "name", "created_at", "settings", "session_version" FROM "users";
DROP TABLE "users";
ALTER TABLE "users_new" RENAME TO "users";

-- One password account per email, case-insensitively; sign-in looks it up by email.
CREATE UNIQUE INDEX "users_password_email" ON "users" (lower("email")) WHERE "password_hash" IS NOT NULL;
