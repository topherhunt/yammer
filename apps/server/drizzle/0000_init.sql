-- Initial schema for the Yammer app database (plan.md sec 4). Applied at server
-- startup by src/db/migrate.ts, and to every in-memory test database
-- (src/test-support.ts), so this file is the single source of truth for the table
-- shapes. JSON columns are text; drizzle's json mode serializes and parses them.

CREATE TABLE "users" (
  "id" text PRIMARY KEY NOT NULL,
  "google_sub" text NOT NULL UNIQUE,
  "email" text NOT NULL,
  "name" text NOT NULL,
  "created_at" text NOT NULL,
  "settings" text NOT NULL
);

-- Deleting a user removes their documents and, through the versions FKs, their history.
CREATE TABLE "documents" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "created_at" text NOT NULL,
  "updated_at" text NOT NULL,
  "current_version_id" text,
  "undo_stack" text NOT NULL,
  "undo_cursor" integer NOT NULL
);

-- UNIQUE(document_id, seq) is the seq-race backstop: two appends of the same next
-- seq cannot both persist (the route maps the violation to a 409).
CREATE TABLE "versions" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "document_id" text NOT NULL REFERENCES "documents"("id") ON DELETE CASCADE,
  "seq" integer NOT NULL,
  "parent_version_id" text,
  "author" text NOT NULL,
  "kind" text NOT NULL,
  "summary" text NOT NULL,
  "full_text" text NOT NULL,
  "diff" text NOT NULL,
  "created_at" text NOT NULL,
  "restored_from_version_id" text,
  CONSTRAINT "versions_document_seq_unique" UNIQUE ("document_id", "seq")
);

-- Prompt texts (system prompt, envelope schema, research prompt), one row per
-- distinct text, keyed by its sha256.
CREATE TABLE "prompt_texts" (
  "hash" text PRIMARY KEY NOT NULL,
  "text" text NOT NULL,
  "created_at" text NOT NULL
);

-- One row per LLM request, shaped so the diagnostic export can rebuild exactly what
-- the model saw without copying the document or the chat into every row: the
-- document text comes from `versions` (document_version_id), the chat from the
-- per-session chain of chat deltas (prev_turn_id + chat_keep + chat_added), and the
-- prompt texts from `prompt_texts` by hash. user_message_hash verifies the rebuild.
-- The id is client-generated; session_id is one page load. document_id has no FK:
-- a new document's seq-0 version may persist after the turn that created it.
CREATE TABLE "turns" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "session_id" text NOT NULL,
  "prev_turn_id" text,
  "document_id" text,
  "document_version_id" text,
  "created_at" text NOT NULL,
  "transcript" text NOT NULL,
  "stt_meta" text,
  "context" text NOT NULL,
  "chat_keep" integer NOT NULL,
  "chat_added" text NOT NULL,
  "system_prompt_hash" text NOT NULL,
  "envelope_schema_hash" text NOT NULL,
  "user_message_hash" text NOT NULL,
  "llm_model" text NOT NULL,
  "llm_raw_response" text,
  "chat_message" text,
  "actions" text,
  "usage" text,
  "error" text,
  "outcome" text
);

-- One row per research request: what was searched, which pages were read (URL and
-- size only, never page text), and the digested note.
CREATE TABLE "research_runs" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "session_id" text NOT NULL,
  "turn_id" text,
  "created_at" text NOT NULL,
  "queries" text NOT NULL,
  "trace" text NOT NULL,
  "prompt_hash" text,
  "llm_model" text,
  "note" text,
  "usage" text,
  "error" text
);

CREATE INDEX "documents_user_idx" ON "documents" ("user_id");
-- Case-insensitive unique document names per user (plan.md sec 4): voice
-- addressing ("open my journal") depends on unambiguous names. SQLite's lower()
-- folds ASCII only, so "Émile" and "émile" are distinct names.
CREATE UNIQUE INDEX "documents_user_lower_name_idx" ON "documents" ("user_id", lower("name"));
CREATE INDEX "versions_doc_idx" ON "versions" ("user_id", "document_id", "seq");
CREATE INDEX "turn_log_session_idx" ON "turns" ("user_id", "session_id");
CREATE INDEX "turn_log_document_idx" ON "turns" ("user_id", "document_id");
CREATE INDEX "research_runs_session_idx" ON "research_runs" ("user_id", "session_id");
