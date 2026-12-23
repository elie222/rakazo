-- Sole statement so CREATE INDEX CONCURRENTLY runs outside an implicit transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "routines_spaceId_botId_memberUserId_idx" ON "routines"("spaceId", "botId", "memberUserId");
