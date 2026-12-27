-- Additive: the previous release never writes these columns, so its rows take the defaults.
ALTER TABLE "model_credit_entries" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'model',
  ADD COLUMN "botId" TEXT;

-- Paid service calls are reserved under `service:` call ids.
UPDATE "model_credit_entries" SET "kind" = 'paid_service' WHERE "callId" LIKE 'service:%';

-- What a charge paid for and which bot spent it are attribution, as immutable as the rest.
CREATE OR REPLACE FUNCTION billing_credit_identity_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW."organizationId" IS DISTINCT FROM OLD."organizationId" OR NEW."callId" IS DISTINCT FROM OLD."callId"
 OR NEW."userId" IS DISTINCT FROM OLD."userId" OR NEW."spaceId" IS DISTINCT FROM OLD."spaceId"
 OR NEW.provider IS DISTINCT FROM OLD.provider OR NEW.model IS DISTINCT FROM OLD.model OR NEW.source IS DISTINCT FROM OLD.source
 OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW."botId" IS DISTINCT FROM OLD."botId"
 OR (OLD."providerRequestId" IS NOT NULL AND NEW."providerRequestId" IS DISTINCT FROM OLD."providerRequestId")
 THEN RAISE EXCEPTION 'Credit attribution is immutable'; END IF;
 RETURN NEW;
END $$;
