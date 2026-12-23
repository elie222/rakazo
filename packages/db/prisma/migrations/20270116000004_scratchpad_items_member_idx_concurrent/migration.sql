-- Sole statement so CREATE INDEX CONCURRENTLY runs outside an implicit transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "scratchpad_items_spaceId_botId_memberUserId_status_idx" ON "scratchpad_items"("spaceId", "botId", "memberUserId", "status");
