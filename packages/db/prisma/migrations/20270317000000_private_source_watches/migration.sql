CREATE TABLE "proactive_sources" (
  "id" TEXT PRIMARY KEY,
  "spaceId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "botId" TEXT NOT NULL,
  "sourceKey" TEXT NOT NULL,
  "sealedSource" TEXT NOT NULL,
  "sealedState" TEXT,
  "generation" INTEGER NOT NULL DEFAULT 1,
  "revision" INTEGER NOT NULL DEFAULT 1,
  "everyMinutes" INTEGER CHECK ("everyMinutes" BETWEEN 5 AND 1440),
  "paused" BOOLEAN NOT NULL DEFAULT false,
  "lastCheckAt" TIMESTAMP(3),
  "notBefore" TIMESTAMP(3),
  "nextCheckAt" TIMESTAMP(3),
  "failed" BOOLEAN NOT NULL DEFAULT false,
  FOREIGN KEY ("spaceId","userId") REFERENCES "space_members"("spaceId","userId") ON DELETE CASCADE ON UPDATE RESTRICT,
  FOREIGN KEY ("botId","spaceId") REFERENCES "bots"("id","spaceId") ON DELETE CASCADE ON UPDATE RESTRICT
);
CREATE UNIQUE INDEX "proactive_sources_spaceId_userId_sourceKey_key" ON "proactive_sources"("spaceId","userId","sourceKey");
CREATE INDEX "proactive_sources_botId_spaceId_idx" ON "proactive_sources"("botId","spaceId");
CREATE INDEX "proactive_sources_nextCheckAt_idx" ON "proactive_sources"("nextCheckAt");
ALTER TABLE "proactive_sources" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "proactive_sources_tenant" ON "proactive_sources"
  USING ("spaceId" = current_setting('app.space_id', true) AND "userId" = current_setting('app.user_id', true));
CREATE POLICY "proactive_sources_system" ON "proactive_sources" USING ((SELECT app_rls_bypass()));

-- A restore or transfer, including one performed by an older server, cannot inherit consent.
CREATE FUNCTION revoke_bot_sources() RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  DELETE FROM public.proactive_sources WHERE "botId" = OLD.id;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION revoke_bot_sources() FROM PUBLIC;
CREATE TRIGGER revoke_bot_sources BEFORE UPDATE OF "userId", "spaceId", "archivedAt" ON "bots"
FOR EACH ROW WHEN (OLD."userId" IS DISTINCT FROM NEW."userId"
  OR OLD."spaceId" IS DISTINCT FROM NEW."spaceId" OR NEW."archivedAt" IS NOT NULL)
EXECUTE FUNCTION revoke_bot_sources();
ALTER TABLE "bot_email_messages" ADD COLUMN "replyState" TEXT;
CREATE TABLE "proactive_usage" (
  "spaceId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "day" TEXT NOT NULL,
  "reviews" INTEGER NOT NULL,
  "lastAlertAt" TIMESTAMP(3),
  PRIMARY KEY ("spaceId","userId"),
  FOREIGN KEY ("spaceId","userId") REFERENCES "space_members"("spaceId","userId") ON DELETE CASCADE ON UPDATE RESTRICT
);
ALTER TABLE "proactive_usage" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "proactive_usage_tenant" ON "proactive_usage"
  USING ("spaceId" = current_setting('app.space_id', true) AND "userId" = current_setting('app.user_id', true));
CREATE POLICY "proactive_usage_system" ON "proactive_usage" USING ((SELECT app_rls_bypass()));
