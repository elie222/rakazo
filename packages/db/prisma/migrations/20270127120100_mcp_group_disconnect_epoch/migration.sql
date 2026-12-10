-- Adding a defaulted column is safe for the previous release, which never reads it.
ALTER TABLE "mcp_servers" ADD COLUMN "disconnectEpoch" INTEGER NOT NULL DEFAULT 0;
