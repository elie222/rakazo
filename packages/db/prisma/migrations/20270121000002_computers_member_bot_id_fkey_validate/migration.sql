-- Sole statement, own transaction: VALIDATE CONSTRAINT takes only a SHARE UPDATE EXCLUSIVE
-- lock, so computer reads and writes continue while it scans.
ALTER TABLE "computers" VALIDATE CONSTRAINT "computers_memberBotId_fkey";
