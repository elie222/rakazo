ALTER TABLE "runs" ADD COLUMN "routineRecentHistoryOnly" BOOLEAN NOT NULL DEFAULT false, ADD COLUMN "routineItemsDisabled" BOOLEAN NOT NULL DEFAULT false, ADD COLUMN "pageRoutineOwnerComputerAllowed" BOOLEAN;
ALTER TABLE "routines" ADD COLUMN "pageActionId" TEXT;
CREATE UNIQUE INDEX "routines_botId_pageActionId_key" ON "routines" ("botId", "pageActionId");
