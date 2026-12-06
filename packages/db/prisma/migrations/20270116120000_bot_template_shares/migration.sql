-- Additive: the previous release never reads this table. Shares are reviewed and listed across
-- Spaces, like plugin submissions, so the table has no row-level security.
CREATE TABLE "bot_template_shares" (
    "id" TEXT NOT NULL,
    "templateId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "template" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "reason" TEXT,
    "version" INTEGER,
    "reviewedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "bot_template_shares_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "bot_template_shares_botId_status_idx" ON "bot_template_shares"("botId", "status");
CREATE INDEX "bot_template_shares_templateId_status_idx" ON "bot_template_shares"("templateId", "status");
CREATE INDEX "bot_template_shares_status_createdAt_idx" ON "bot_template_shares"("status", "createdAt");
CREATE INDEX "bot_template_shares_userId_idx" ON "bot_template_shares"("userId");

ALTER TABLE "bot_template_shares" ADD CONSTRAINT "bot_template_shares_botId_fkey" FOREIGN KEY ("botId") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "bot_template_shares" ADD CONSTRAINT "bot_template_shares_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
