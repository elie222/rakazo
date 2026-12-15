CREATE INDEX CONCURRENTLY "phone_calls_pending_work_idx" ON "phone_calls" ("id")
WHERE "wakePending" OR ("endedAt" IS NULL AND "endReason" IS NOT NULL);
