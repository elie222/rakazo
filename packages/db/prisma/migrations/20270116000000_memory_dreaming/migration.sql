-- AlterTable
ALTER TABLE "bots" ADD COLUMN "memoryReview" BOOLEAN NOT NULL DEFAULT true;

-- CreateTable
CREATE TABLE "memory_dream_runs" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "botId" TEXT,
    "threadId" TEXT,
    "status" TEXT NOT NULL,
    "triggerReason" TEXT NOT NULL,
    "rejectReason" TEXT,
    "promptVersion" TEXT NOT NULL,
    "modelProvider" TEXT,
    "modelId" TEXT,
    "cursorFromSeq" INTEGER,
    "cursorToSeq" INTEGER,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "cacheReadTokens" INTEGER NOT NULL DEFAULT 0,
    "stats" JSONB NOT NULL,
    "beforeRevisions" JSONB,
    "afterRevisions" JSONB,
    "hasSharedSignals" BOOLEAN NOT NULL DEFAULT false,
    "sharedSignalsConsumedAt" TIMESTAMP(3),
    "sharedSignals" TEXT,
    "snapshot" TEXT,
    "revertedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "memory_dream_runs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "memory_dream_runs_spaceId_scope_botId_createdAt_idx" ON "memory_dream_runs"("spaceId", "scope", "botId", "createdAt");

-- CreateIndex
CREATE INDEX "memory_dream_runs_spaceId_hasSharedSignals_sharedSignalsCon_idx" ON "memory_dream_runs"("spaceId", "hasSharedSignals", "sharedSignalsConsumedAt");

-- CreateIndex
CREATE INDEX "memory_dream_runs_spaceId_userId_idx" ON "memory_dream_runs"("spaceId", "userId");

-- CreateIndex
CREATE INDEX "memory_dream_runs_botId_idx" ON "memory_dream_runs"("botId");

-- AddForeignKey
ALTER TABLE "memory_dream_runs" ADD CONSTRAINT "memory_dream_runs_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_dream_runs" ADD CONSTRAINT "memory_dream_runs_botId_fkey" FOREIGN KEY ("botId") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "memory_dream_runs" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "memory_dream_runs_tenant" ON "memory_dream_runs"
    USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
CREATE POLICY "memory_dream_runs_system" ON "memory_dream_runs"
    USING ((SELECT app_rls_bypass()));
