-- The turn log, reshaped so the diagnostic export can rebuild exactly what the
-- model saw on each turn without copying the document or the chat into every row:
-- the document text comes from `versions` (document_version_id), the chat from the
-- per-session chain of chat deltas (prev_turn_id + chat_keep + chat_added), and the
-- prompt texts from `prompt_texts` by hash. user_message_hash verifies the rebuild.

-- The previous turns table keeps its rows under a new name; the app no longer reads
-- it. Its primary-key index is still named "turns_pkey", hence the explicit
-- constraint name on the new table.
ALTER TABLE "turns" RENAME TO "turns_legacy_v1";

-- Prompt texts (system prompt, envelope schema, research prompt), one row per
-- distinct text, keyed by its sha256.
CREATE TABLE "prompt_texts" (
  "hash" text PRIMARY KEY NOT NULL,
  "text" text NOT NULL,
  "created_at" text NOT NULL
);

-- One row per LLM request. The id is client-generated; session_id is one page
-- load. document_id has no FK: a new document's seq-0 version may persist after
-- the turn that created it.
CREATE TABLE "turns" (
  "id" text NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "session_id" text NOT NULL,
  "prev_turn_id" text,
  "document_id" text,
  "document_version_id" text,
  "created_at" text NOT NULL,
  "transcript" text NOT NULL,
  "stt_meta" jsonb,
  "context" jsonb NOT NULL,
  "chat_keep" integer NOT NULL,
  "chat_added" jsonb NOT NULL,
  "system_prompt_hash" text NOT NULL,
  "envelope_schema_hash" text NOT NULL,
  "user_message_hash" text NOT NULL,
  "llm_model" text NOT NULL,
  "llm_raw_response" jsonb,
  "chat_message" text,
  "actions" jsonb,
  "usage" jsonb,
  "error" text,
  "outcome" jsonb,
  CONSTRAINT "turn_log_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "turn_log_session_idx" ON "turns" ("user_id", "session_id");
CREATE INDEX "turn_log_document_idx" ON "turns" ("user_id", "document_id");

-- One row per research request: what was searched, which pages were read (URL and
-- size only, never page text), and the digested note.
CREATE TABLE "research_runs" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "session_id" text NOT NULL,
  "turn_id" text,
  "created_at" text NOT NULL,
  "queries" jsonb NOT NULL,
  "trace" jsonb NOT NULL,
  "prompt_hash" text,
  "llm_model" text,
  "note" text,
  "usage" jsonb,
  "error" text
);

CREATE INDEX "research_runs_session_idx" ON "research_runs" ("user_id", "session_id");
