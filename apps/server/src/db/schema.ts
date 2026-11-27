// Drizzle table definitions. Every row except `users` carries a userId and every
// query filters on it -- per-user isolation is a hard invariant (plan.md sec 4).
//
// Timestamps are stored as ISO-8601 TEXT (not native timestamptz): the domain
// types (Version.createdAt, Turn.createdAt, ...) are all `string`, the core injects
// them as `new Date().toISOString()`, and text avoids driver timezone-coercion
// surprises. JSON payloads (settings, diff, actions, usage, ...) are text columns
// in drizzle's json mode, which serializes on write and parses on read.

import { sql } from "drizzle-orm";
import { integer, sqliteTable, text, unique, uniqueIndex } from "drizzle-orm/sqlite-core";
import type {
  CompactContext,
  DiffHunk,
  TurnOutcome,
  Settings,
  Usage,
  VersionKind,
  Author,
} from "@yammer/shared";

const json = (name: string) => text(name, { mode: "json" });

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  googleSub: text("google_sub").notNull().unique(),
  email: text("email").notNull(),
  name: text("name").notNull(),
  createdAt: text("created_at").notNull(),
  settings: json("settings").notNull().$type<Settings>(),
});

export const documents = sqliteTable(
  "documents",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    currentVersionId: text("current_version_id"),
    // Undo timeline persisted per document (plan.md sec 4). undoStack is the
    // ordered version-id subsequence reachable by undo/redo; undoCursor indexes the
    // version the document currently reflects.
    undoStack: json("undo_stack").notNull().$type<string[]>(),
    undoCursor: integer("undo_cursor").notNull(),
  },
  (t) => [
    // Case-insensitive unique document names per user: "open my journal" must
    // resolve to exactly one document (plan.md sec 4). The unique index on
    // lower(name) is the true backstop; the repo pre-checks only for a clean 409.
    uniqueIndex("documents_user_lower_name_idx").on(t.userId, sql`lower(${t.name})`),
  ],
);

export const versions = sqliteTable(
  "versions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    documentId: text("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    parentVersionId: text("parent_version_id"),
    author: text("author").notNull().$type<Author>(),
    kind: text("kind").notNull().$type<VersionKind>(),
    summary: text("summary").notNull(),
    fullText: text("full_text").notNull(),
    diff: json("diff").notNull().$type<DiffHunk[]>(),
    createdAt: text("created_at").notNull(),
    restoredFromVersionId: text("restored_from_version_id"),
  },
  (t) => [
    // The true-concurrent seq-race backstop: two clients racing to append the same
    // next seq cannot both win (the route maps the violation to a 409).
    unique("versions_document_seq_unique").on(t.documentId, t.seq),
  ],
);

// Shapes and rationale: drizzle/0000_init.sql.
export const turns = sqliteTable("turns", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  sessionId: text("session_id").notNull(),
  prevTurnId: text("prev_turn_id"),
  documentId: text("document_id"),
  documentVersionId: text("document_version_id"),
  createdAt: text("created_at").notNull(),
  transcript: text("transcript").notNull(),
  sttMeta: json("stt_meta"),
  context: json("context").notNull().$type<CompactContext>(),
  chatKeep: integer("chat_keep").notNull(),
  chatAdded: json("chat_added").notNull().$type<ChatLine[]>(),
  systemPromptHash: text("system_prompt_hash").notNull(),
  envelopeSchemaHash: text("envelope_schema_hash").notNull(),
  userMessageHash: text("user_message_hash").notNull(),
  llmModel: text("llm_model").notNull(),
  lookups: json("lookups").notNull().$type<LookupCall[]>(),
  llmRawResponse: json("llm_raw_response"),
  chatMessage: text("chat_message"),
  actions: json("actions").$type<unknown[]>(),
  usage: json("usage").$type<Usage>(),
  error: text("error"),
  outcome: json("outcome").$type<TurnOutcome>(),
});

export const promptTexts = sqliteTable("prompt_texts", {
  hash: text("hash").primaryKey(),
  text: text("text").notNull(),
  createdAt: text("created_at").notNull(),
});

export const researchRuns = sqliteTable("research_runs", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  sessionId: text("session_id").notNull(),
  turnId: text("turn_id"),
  createdAt: text("created_at").notNull(),
  queries: json("queries").notNull().$type<string[]>(),
  trace: json("trace").notNull().$type<ResearchTrace>(),
  promptHash: text("prompt_hash"),
  llmModel: text("llm_model"),
  note: text("note"),
  usage: json("usage").$type<Usage>(),
  error: text("error"),
});

/** One chat line as the model saw it. */
export type ChatLine = { role: string; text: string };

/** One read-only tool call the model made mid-turn, and the text it got back. */
export interface LookupCall {
  name: string;
  input: unknown;
  result: string;
}

/** What a research run searched and read (URLs and sizes only, never page text). */
export interface ResearchTrace {
  results: { title: string; url: string }[];
  pages: ({ url: string; chars: number } | { url: string; error: string })[];
  searchErrors: { query: string; error: string }[];
}

/** The full schema object, passed to drizzle() so the relational config is set. */
export const schema = { users, documents, versions, turns, promptTexts, researchRuns };
