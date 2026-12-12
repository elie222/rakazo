-- Additive: older releases never read or write it.
ALTER TABLE "mcp_servers" ADD COLUMN "persistResults" BOOLEAN NOT NULL DEFAULT false;
