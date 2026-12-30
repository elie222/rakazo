-- CreateTable
CREATE TABLE "memory_suggestions" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "proposerUserId" TEXT NOT NULL,
    "sourceRunId" TEXT,
    "sourceThreadId" TEXT,
    "content" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "reviewerUserId" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "memory_suggestions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "memory_suggestions_status_chk" CHECK ("status" IN ('pending', 'approved', 'rejected'))
);

-- CreateIndex
CREATE INDEX "memory_suggestions_spaceId_botId_status_idx" ON "memory_suggestions"("spaceId", "botId", "status");

-- CreateIndex
CREATE INDEX "memory_suggestions_spaceId_proposerUserId_idx" ON "memory_suggestions"("spaceId", "proposerUserId");

-- AddForeignKey
ALTER TABLE "memory_suggestions" ADD CONSTRAINT "memory_suggestions_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_suggestions" ADD CONSTRAINT "memory_suggestions_botId_fkey" FOREIGN KEY ("botId") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "memory_suggestions" TO rakazo_app;
  END IF;
END $$;

-- A suggestion comes from one member's private chat: only that member, the bot's creator and
-- the Space's owners see it, so a query that forgets to filter still shows no one else.
ALTER TABLE "memory_suggestions" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "memory_suggestions_tenant" ON "memory_suggestions"
    USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '')
      AND (
        "proposerUserId" = NULLIF(current_setting('app.user_id', true), '')
        OR EXISTS (
          SELECT 1 FROM "bots" b
          WHERE b."id" = "memory_suggestions"."botId"
            AND b."userId" = NULLIF(current_setting('app.user_id', true), '')
        )
        OR EXISTS (
          SELECT 1 FROM "space_members" m
          WHERE m."spaceId" = "memory_suggestions"."spaceId"
            AND m."userId" = NULLIF(current_setting('app.user_id', true), '')
            AND 'owner' = ANY(string_to_array(replace(m."role", ' ', ''), ','))
        )
      ));
CREATE POLICY "memory_suggestions_system" ON "memory_suggestions"
    USING ((SELECT app_rls_bypass()));
