-- Keep each concurrent build outside an implicit transaction.
CREATE INDEX CONCURRENTLY "capability_installs_inventoryOrganizationId_idx" ON capability_installs ("inventoryOrganizationId");
