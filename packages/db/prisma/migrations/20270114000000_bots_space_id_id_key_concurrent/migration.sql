-- Sole statement in this migration so it runs outside an implicit transaction and bot writes
-- keep going while the index builds. bot_members references bots by (spaceId, id).
CREATE UNIQUE INDEX CONCURRENTLY "bots_spaceId_id_key" ON "bots"("spaceId", "id");
