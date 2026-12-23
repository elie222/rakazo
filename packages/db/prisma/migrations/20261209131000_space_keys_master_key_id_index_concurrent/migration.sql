-- Sole statement in this migration so it runs outside an implicit
-- transaction: CREATE INDEX CONCURRENTLY errors inside one.
-- Supports `SELECT DISTINCT ON ("masterKeyId") ... ORDER BY "masterKeyId", id`
-- in `PgSpaceKeyStore.sampleByMasterKey` without a seq scan + sort on `space_keys`.
CREATE INDEX CONCURRENTLY "space_keys_masterKeyId_id_idx" ON "space_keys"("masterKeyId", "id");
