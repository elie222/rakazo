ALTER TABLE "computers"
  ADD COLUMN "homeDiskProvider" TEXT,
  ADD COLUMN "homeDiskId" TEXT,
  ADD COLUMN "homeDiskMountTokenId" TEXT;

CREATE UNIQUE INDEX "computers_homeDiskId_key" ON "computers"("homeDiskId");
