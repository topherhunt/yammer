-- Feedback the user sent the developer from the feedback dialog. session_log is the diagnostic log (JSON) when the user chose to include it, else NULL.
CREATE TABLE "feedback" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "message" text NOT NULL,
  "session_log" text,
  "created_at" text NOT NULL
);
