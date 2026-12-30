ALTER TABLE "bots" ADD COLUMN "externalChatId" TEXT, ADD COLUMN "externalChatRevision" INTEGER;
ALTER TABLE "runs" ADD COLUMN "externalChatId" TEXT, ADD COLUMN "externalChatRevision" INTEGER;
CREATE UNIQUE INDEX "bots_externalChatId_key" ON "bots"("externalChatId");
