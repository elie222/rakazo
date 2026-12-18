ALTER TABLE "model_credit_accounts" ADD COLUMN "auditedMicros" BIGINT NOT NULL DEFAULT 0,
ADD COLUMN "auditedBefore" TIMESTAMP(3);
