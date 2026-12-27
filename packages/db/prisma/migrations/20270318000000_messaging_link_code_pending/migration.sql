-- A link code sent from a chat with no identity yet waits for a YES from that chat before it
-- binds. Nullable so the previous release keeps issuing and redeeming codes during deploys.
ALTER TABLE "messaging_link_codes" ADD COLUMN "pendingProvider" TEXT;
ALTER TABLE "messaging_link_codes" ADD COLUMN "pendingAddress" TEXT;
CREATE INDEX "messaging_link_codes_pendingProvider_pendingAddress_idx" ON "messaging_link_codes"("pendingProvider", "pendingAddress");
