ALTER TABLE "bots" ADD COLUMN "browserEgress" JSONB;
ALTER TABLE "runs" ADD COLUMN "browserEgressRoute" TEXT;
ALTER TABLE "runs" ADD COLUMN "browserEgressDeviceId" TEXT;
