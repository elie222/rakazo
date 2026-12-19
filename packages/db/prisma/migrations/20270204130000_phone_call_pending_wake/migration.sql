SET LOCAL lock_timeout = '5s';
ALTER TABLE "phone_calls" ADD COLUMN "wakePending" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "userHangupPending" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "lastBatchId" UUID;
