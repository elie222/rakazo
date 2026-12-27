ALTER TABLE "bots" ADD COLUMN "primaryForUserId" TEXT,
  ADD COLUMN "proactiveEnabled" BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX "bots_primaryForUserId_key" ON "bots"("primaryForUserId");
