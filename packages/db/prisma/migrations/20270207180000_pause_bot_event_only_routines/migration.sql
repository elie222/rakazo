-- Keep saved subscriptions for rollback. Routines with another trigger still run normally.
UPDATE "routines"
SET "active" = false, "nextRunAt" = NULL, "resumeOnRestore" = false
WHERE "spaceEvents" <> '[]'::jsonb
  AND ("active" OR "resumeOnRestore")
  AND cardinality("crons") = 0
  AND NOT "webhookEnabled" AND NOT "githubEnabled"
  AND "messageProvider" IS NULL AND "emailSenders" IS NULL AND "watch" IS NULL;
