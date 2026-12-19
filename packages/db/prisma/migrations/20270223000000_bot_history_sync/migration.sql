ALTER TABLE "threads" ADD COLUMN "historyPrunedUpToSeq" INTEGER;

CREATE INDEX "events_threadId_type_seq_idx" ON "events"("threadId", "type", "seq");
