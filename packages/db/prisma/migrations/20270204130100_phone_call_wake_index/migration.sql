CREATE INDEX CONCURRENTLY "phone_calls_pending_wake_idx" ON "phone_calls" ("id") WHERE "wakePending";
