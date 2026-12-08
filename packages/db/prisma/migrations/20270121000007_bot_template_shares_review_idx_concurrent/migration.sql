-- Sole statement so CREATE INDEX CONCURRENTLY runs outside an implicit transaction. Serves the
-- admin review history, which pages by newest decision first.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "bot_template_shares_status_reviewedAt_id_idx"
  ON "bot_template_shares"("status", "reviewedAt" DESC, "id");
