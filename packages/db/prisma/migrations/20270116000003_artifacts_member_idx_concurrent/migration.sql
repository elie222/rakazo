-- Sole statement so CREATE INDEX CONCURRENTLY runs outside an implicit transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "artifacts_spaceId_botId_memberUserId_idx" ON "artifacts"("spaceId", "botId", "memberUserId");
