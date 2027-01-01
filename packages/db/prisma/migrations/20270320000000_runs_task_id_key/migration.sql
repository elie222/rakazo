-- Reject ambiguous legacy identities before moving any instructions.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "runs_taskId_key" ON runs ("taskId");
