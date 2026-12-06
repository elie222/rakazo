-- Adding a nullable column and an index is safe for the previous release, which never reads it.
ALTER TABLE "mcp_servers" ADD COLUMN "groupKey" TEXT;

CREATE INDEX "mcp_servers_userId_groupKey_idx" ON "mcp_servers"("userId", "groupKey");
