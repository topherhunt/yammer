-- Turns logged before the context carried the user's clock never recorded their time zone: give them UTC at the moment the turn was logged.
UPDATE "turns" SET "context" = json_set("context", '$.clock', json_object('now', "created_at", 'timeZone', 'UTC'));
