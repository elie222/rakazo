-- Additive nullable column so the previous release keeps working during deploys.
ALTER TABLE "cloud_agents" ADD COLUMN "launchGrant" TEXT;
