-- Additive: the previous release never writes these columns, so its runs are never charged to
-- the credit ledger and keep counting against its separate computer allowance.
ALTER TABLE "computer_runs" ADD COLUMN "hourlyPriceMicros" BIGINT,
  ADD COLUMN "billedFrom" TIMESTAMP(3),
  ADD COLUMN "heldUntil" TIMESTAMP(3),
  ADD COLUMN "settledAt" TIMESTAMP(3);
