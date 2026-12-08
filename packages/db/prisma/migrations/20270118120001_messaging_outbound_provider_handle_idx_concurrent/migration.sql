-- Sole statement so CREATE INDEX CONCURRENTLY runs outside an implicit transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "messaging_outbound_provider_providerHandle_idx" ON "messaging_outbound"("provider", "providerHandle");
