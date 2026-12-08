-- Sole statement so CREATE INDEX CONCURRENTLY runs outside an implicit transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "threads_spaceId_memberUserId_idx" ON "threads"("spaceId", "memberUserId");
