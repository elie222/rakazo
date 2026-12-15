-- deferred
-- Keep this optional index build out of the upgrade that adds the columns and locks live tables.
-- If interrupted, check pg_index.indisvalid. For an invalid index, run
-- DROP INDEX CONCURRENTLY IF EXISTS "phone_calls_pending_work_idx";
-- outside a transaction before resolving this migration as rolled back and retrying.
CREATE INDEX CONCURRENTLY "phone_calls_pending_work_idx" ON "phone_calls" ("id")
WHERE "wakePending" OR ("endedAt" IS NULL AND ("endReason" IS NOT NULL OR "userHangupPending"));
