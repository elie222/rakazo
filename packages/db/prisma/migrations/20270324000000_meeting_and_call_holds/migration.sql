-- Additive: the previous release never writes these columns, so the meetings and calls it starts
-- are never charged to the credit ledger.
ALTER TABLE "meeting_sessions" ADD COLUMN "hourlyPriceMicros" BIGINT,
  ADD COLUMN "billedFrom" TIMESTAMP(3),
  ADD COLUMN "heldUntil" TIMESTAMP(3),
  ADD COLUMN "settledAt" TIMESTAMP(3);

ALTER TABLE "phone_calls" ADD COLUMN "hourlyPriceMicros" BIGINT,
  ADD COLUMN "billedFrom" TIMESTAMP(3),
  ADD COLUMN "heldUntil" TIMESTAMP(3),
  ADD COLUMN "settledAt" TIMESTAMP(3);
