-- The read-only tools (list_documents, ...) the model called during a turn, in call
-- order: a JSON array of { name, input, result }, where result is exactly the text
-- the model got back.
ALTER TABLE "turns" ADD COLUMN "lookups" text NOT NULL DEFAULT '[]';
