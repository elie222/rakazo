-- Additive: the previous release never reads this column.
ALTER TABLE "mcp_servers" ADD COLUMN "accountOfId" TEXT;

CREATE INDEX "mcp_servers_accountOfId_idx" ON "mcp_servers"("accountOfId");

ALTER TABLE "mcp_servers" ADD CONSTRAINT "mcp_servers_accountOfId_fkey" FOREIGN KEY ("accountOfId") REFERENCES "mcp_servers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
