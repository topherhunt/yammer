-- Every session cookie carries the account's session version; logout increments it, ending all of the account's sessions.
ALTER TABLE "users" ADD COLUMN "session_version" integer NOT NULL DEFAULT 0;
