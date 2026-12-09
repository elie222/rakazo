ALTER TABLE "runs" ADD COLUMN "routineRecentHistoryOnly" BOOLEAN NOT NULL DEFAULT false, ADD COLUMN "routineItemsDisabled" BOOLEAN NOT NULL DEFAULT false, ADD COLUMN "startedFromPage" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "routines" ADD COLUMN "pageActionId" TEXT;
