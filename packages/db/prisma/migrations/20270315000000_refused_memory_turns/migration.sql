CREATE TABLE "refused_memory_turns" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "runId" TEXT NOT NULL REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "sourceMessageId" TEXT NOT NULL REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "destination" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "storage" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "messageIds" TEXT[] NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "refused_memory_turns_runId_key" ON "refused_memory_turns" ("runId");
CREATE INDEX "refused_memory_turns_sourceMessageId_idx" ON "refused_memory_turns" ("sourceMessageId");
CREATE INDEX "refused_memory_turns_destination_storage_createdAt_idx" ON "refused_memory_turns" ("destination", "storage", "createdAt");

ALTER TABLE "refused_memory_turns" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "refused_memory_turns_tenant" ON "refused_memory_turns"
    USING (EXISTS (
        SELECT 1 FROM "runs" r
        WHERE r."id" = "refused_memory_turns"."runId"
          AND r."sourceMessageId" = "refused_memory_turns"."sourceMessageId"
          AND r."spaceId" = current_setting('app.space_id', true)
          AND r."userId" = current_setting('app.user_id', true)
    ));
CREATE POLICY "refused_memory_turns_system" ON "refused_memory_turns"
    USING ((SELECT app_rls_bypass()));
