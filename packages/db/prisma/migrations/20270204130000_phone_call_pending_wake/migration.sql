ALTER TABLE "phone_calls" ADD COLUMN "wakePending" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "lastBatchId" UUID;
