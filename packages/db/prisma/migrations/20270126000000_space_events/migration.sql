-- Additive: the previous release never reads or writes the new columns or table.
ALTER TABLE "routines" ADD COLUMN "spaceEvents" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "bots" ADD COLUMN "eventPrefix" TEXT;
CREATE UNIQUE INDEX "bots_spaceId_eventPrefix_key" ON "bots"("spaceId", "eventPrefix");

-- CreateTable
CREATE TABLE "space_events" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "topic" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "hop" INTEGER NOT NULL,
    "runId" TEXT,
    "routineId" TEXT,
    "effectKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "space_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "space_events_spaceId_createdAt_idx" ON "space_events"("spaceId", "createdAt");

-- CreateIndex
CREATE INDEX "space_events_botId_topic_createdAt_idx" ON "space_events"("botId", "topic", "createdAt");

-- CreateIndex
CREATE INDEX "space_events_createdAt_id_idx" ON "space_events"("createdAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "space_events_botId_effectKey_key" ON "space_events"("botId", "effectKey");

-- AddForeignKey
ALTER TABLE "space_events" ADD CONSTRAINT "space_events_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "space_events" ADD CONSTRAINT "space_events_botId_fkey" FOREIGN KEY ("botId") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "space_events" TO rakazo_app;
  END IF;
END $$;

-- An agent's events belong to its owner, as the routines that hear them do.
ALTER TABLE "space_events" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "space_events_tenant" ON "space_events"
    USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '')
      AND "userId" = NULLIF(current_setting('app.user_id', true), ''));
CREATE POLICY "space_events_system" ON "space_events"
    USING ((SELECT app_rls_bypass()));
