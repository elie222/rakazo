CREATE TABLE "board_suggestion_plans" (
  "id" TEXT PRIMARY KEY,
  "spaceId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "botId" TEXT NOT NULL REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "connectionIds" TEXT[] NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT false,
  "nextScanAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  FOREIGN KEY ("spaceId", "userId") REFERENCES "space_members"("spaceId", "userId") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "board_suggestion_plans_spaceId_userId_key" ON "board_suggestion_plans"("spaceId", "userId");
CREATE INDEX "board_suggestion_plans_enabled_nextScanAt_idx" ON "board_suggestion_plans"("enabled", "nextScanAt");

CREATE TABLE "board_suggestions" (
  "id" TEXT PRIMARY KEY,
  "spaceId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "botId" TEXT NOT NULL REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "fingerprint" TEXT NOT NULL,
  "proposal" JSONB NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "snoozedUntil" TIMESTAMP(3),
  "ticketId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  FOREIGN KEY ("spaceId", "userId") REFERENCES "space_members"("spaceId", "userId") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "board_suggestions_spaceId_userId_fingerprint_key" ON "board_suggestions"("spaceId", "userId", "fingerprint");
CREATE INDEX "board_suggestions_spaceId_userId_status_idx" ON "board_suggestions"("spaceId", "userId", "status");
CREATE INDEX "board_suggestions_expiresAt_idx" ON "board_suggestions"("expiresAt");

ALTER TABLE "board_suggestion_plans" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "board_suggestion_plans_tenant" ON "board_suggestion_plans"
  USING ("spaceId" = current_setting('app.space_id', true) AND "userId" = current_setting('app.user_id', true));
CREATE POLICY "board_suggestion_plans_system" ON "board_suggestion_plans" USING ((SELECT app_rls_bypass()));

ALTER TABLE "board_suggestions" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "board_suggestions_tenant" ON "board_suggestions"
  USING ("spaceId" = current_setting('app.space_id', true) AND "userId" = current_setting('app.user_id', true));
CREATE POLICY "board_suggestions_system" ON "board_suggestions" USING ((SELECT app_rls_bypass()));
