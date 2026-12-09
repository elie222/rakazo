-- Sole statement so CREATE INDEX CONCURRENTLY runs outside an implicit transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "runs_botId_leaseFence_idx" ON "runs"("botId", "leaseFence");
