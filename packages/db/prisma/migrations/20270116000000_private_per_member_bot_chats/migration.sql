-- Additive: the previous release never writes these columns, and reads them as absent.
ALTER TABLE "bots" ADD COLUMN "conversationMode" TEXT NOT NULL DEFAULT 'shared';
ALTER TABLE "bots" ADD CONSTRAINT "bots_conversation_mode_chk"
  CHECK ("conversationMode" IN ('shared', 'private'));

ALTER TABLE "threads" ADD COLUMN "memberBotId" TEXT;
ALTER TABLE "threads" ADD COLUMN "memberUserId" TEXT;
ALTER TABLE "artifacts" ADD COLUMN "memberUserId" TEXT;
ALTER TABLE "scratchpad_items" ADD COLUMN "memberUserId" TEXT;
ALTER TABLE "routines" ADD COLUMN "memberUserId" TEXT;
ALTER TABLE "pages" ADD COLUMN "memberUserId" TEXT;

-- NOT VALID lets the constraints commit without scanning threads under their locks; each is
-- validated in its own later migration, which lets reads and writes continue.
ALTER TABLE "threads" ADD CONSTRAINT "threads_memberBotId_fkey" FOREIGN KEY ("memberBotId") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;

-- A member's private chat with a bot is owned by that bot, for that member alone.
ALTER TABLE "threads" DROP CONSTRAINT "threads_owner_chk";
ALTER TABLE "threads" ADD CONSTRAINT "threads_owner_chk" CHECK (
  num_nonnulls("botId", "groupId", "externalConversationId", "helperBotId", "memberBotId") = 1
) NOT VALID;
ALTER TABLE "threads" ADD CONSTRAINT "threads_member_pair_chk" CHECK (
  ("memberBotId" IS NULL OR "memberUserId" IS NOT NULL)
  AND ("memberUserId" IS NULL OR "memberBotId" IS NOT NULL OR "helperBotId" IS NOT NULL)
) NOT VALID;

-- CreateTable
CREATE TABLE "member_memory_documents" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "memberUserId" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "member_memory_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "member_memory_revisions" (
    "id" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "content" TEXT NOT NULL,
    "sourceRunId" TEXT,
    "sourceThreadId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "member_memory_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "member_memory_documents_spaceId_memberUserId_idx" ON "member_memory_documents"("spaceId", "memberUserId");

-- CreateIndex
CREATE INDEX "member_memory_documents_botId_idx" ON "member_memory_documents"("botId");

-- CreateIndex
CREATE UNIQUE INDEX "member_memory_documents_spaceId_botId_memberUserId_path_key" ON "member_memory_documents"("spaceId", "botId", "memberUserId", "path");

-- CreateIndex
CREATE INDEX "member_memory_revisions_documentId_revision_idx" ON "member_memory_revisions"("documentId", "revision");

-- AddForeignKey
ALTER TABLE "member_memory_documents" ADD CONSTRAINT "member_memory_documents_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "member_memory_documents" ADD CONSTRAINT "member_memory_documents_botId_fkey" FOREIGN KEY ("botId") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "member_memory_revisions" ADD CONSTRAINT "member_memory_revisions_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "member_memory_documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "member_memory_documents", "member_memory_revisions" TO rakazo_app;
  END IF;
END $$;

-- Private memory: only its member, in its Space.
ALTER TABLE "member_memory_documents" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "member_memory_documents_tenant" ON "member_memory_documents"
    USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '')
      AND "memberUserId" = NULLIF(current_setting('app.user_id', true), ''));
CREATE POLICY "member_memory_documents_system" ON "member_memory_documents"
    USING ((SELECT app_rls_bypass()));

ALTER TABLE "member_memory_revisions" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "member_memory_revisions_tenant" ON "member_memory_revisions"
    USING (EXISTS (
      SELECT 1 FROM "member_memory_documents" d
      WHERE d."id" = "member_memory_revisions"."documentId"
        AND d."spaceId" = NULLIF(current_setting('app.space_id', true), '')
        AND d."memberUserId" = NULLIF(current_setting('app.user_id', true), '')
    ));
CREATE POLICY "member_memory_revisions_system" ON "member_memory_revisions"
    USING ((SELECT app_rls_bypass()));
