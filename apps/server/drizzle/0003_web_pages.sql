-- Web research runs as read-only lookups inside a turn (web_search, read_page, list_sources), so the separate research pipeline and its log are gone. Its runs were never deployed; they are dropped, not converted.
DROP INDEX "research_runs_session_idx";
DROP TABLE "research_runs";

-- The user's web library: the text of every page a search returned or the model fetched, one row per URL, kept permanently so later turns and sessions can re-read it. last_read_at is set when the model reads the page; pages a search returned but nobody read stay NULL and are not listed as sources.
CREATE TABLE "web_pages" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "url" text NOT NULL,
  "title" text NOT NULL,
  "content" text NOT NULL,
  "fetched_at" text NOT NULL,
  "last_read_at" text
);

CREATE UNIQUE INDEX "web_pages_user_url_idx" ON "web_pages" ("user_id", "url");
