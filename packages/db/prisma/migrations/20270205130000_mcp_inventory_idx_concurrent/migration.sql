-- Keep each concurrent build outside an implicit transaction.
CREATE INDEX CONCURRENTLY "mcp_servers_inventoryOrganizationId_idx" ON mcp_servers ("inventoryOrganizationId");
