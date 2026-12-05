-- CreateTable
CREATE TABLE "memory_entries" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "botId" TEXT,
    "scope" TEXT NOT NULL,
    "documentPath" TEXT NOT NULL DEFAULT 'MEMORY.md',
    "authorBotId" TEXT,
    "kind" TEXT NOT NULL DEFAULT 'profile',
    "tier" TEXT NOT NULL DEFAULT 'hot',
    "shortId" TEXT NOT NULL,
    "topic" TEXT NOT NULL DEFAULT 'General',
    "content" TEXT NOT NULL,
    "savedDate" TEXT,
    "expiresAt" TEXT,
    "endsWhen" TEXT,
    "importance" INTEGER NOT NULL DEFAULT 60,
    "hitCount" INTEGER NOT NULL DEFAULT 0,
    "lastUsedAt" TIMESTAMP(3),
    "supersededById" TEXT,
    "sourceRunId" TEXT,
    "sourceThreadId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "memory_entries_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "memory_documents" ADD COLUMN "entriesSyncedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "spaces" ADD COLUMN "lastSharedMemoryShortId" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "bots" ADD COLUMN "lastMemoryShortId" INTEGER NOT NULL DEFAULT 0;

-- CreateIndex
CREATE UNIQUE INDEX "memory_entries_bot_short_id_key" ON "memory_entries"("spaceId", "botId", "shortId") WHERE "scope" = 'bot' AND "botId" IS NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "memory_entries_shared_short_id_key" ON "memory_entries"("spaceId", "shortId") WHERE "scope" = 'user' AND "botId" IS NULL;

-- CreateIndex
CREATE INDEX "memory_entries_lookup_idx" ON "memory_entries"("spaceId", "scope", "botId", "tier", "kind");

-- CreateIndex
CREATE INDEX "memory_entries_space_user_idx" ON "memory_entries"("spaceId", "userId");

-- CreateIndex
CREATE INDEX "memory_entries_superseded_idx" ON "memory_entries"("supersededById");

-- AddForeignKey
ALTER TABLE "memory_entries" ADD CONSTRAINT "memory_entries_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_entries" ADD CONSTRAINT "memory_entries_botId_fkey" FOREIGN KEY ("botId") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_entries" ADD CONSTRAINT "memory_entries_supersededById_fkey" FOREIGN KEY ("supersededById") REFERENCES "memory_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "memory_entries" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "memory_entries_tenant" ON "memory_entries"
    USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
CREATE POLICY "memory_entries_system" ON "memory_entries"
    USING ((SELECT app_rls_bypass()));
