ALTER TABLE "access_grants" ADD COLUMN "allowedKinds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "model_credit_lots" ADD COLUMN "allowedKinds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "model_credit_entries" ADD COLUMN "unbilledMicros" BIGINT NOT NULL DEFAULT 0;
