-- The daily spend cap sums each account's turns since the start of the UTC day.
CREATE INDEX "turn_log_created_idx" ON "turns" ("user_id", "created_at");
