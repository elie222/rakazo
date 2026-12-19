-- Existing servers and those created by older releases stay organization-wide.
ALTER TABLE "mcp_servers" ADD COLUMN "organizationWide" BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE "organization_mcp_server_spaces" (
  "serverId" TEXT NOT NULL,
  "spaceId" TEXT NOT NULL,
  CONSTRAINT "organization_mcp_server_spaces_pkey" PRIMARY KEY ("serverId", "spaceId"),
  CONSTRAINT "organization_mcp_server_spaces_serverId_fkey" FOREIGN KEY ("serverId")
    REFERENCES "mcp_servers"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "organization_mcp_server_spaces_spaceId_fkey" FOREIGN KEY ("spaceId")
    REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "organization_mcp_server_spaces_spaceId_idx" ON "organization_mcp_server_spaces"("spaceId");

-- Tenant queries need only the current Space. Admin writes use the authorized system transaction.
ALTER TABLE "organization_mcp_server_spaces" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "organization_mcp_server_spaces_tenant" ON "organization_mcp_server_spaces"
  FOR SELECT USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
CREATE POLICY "organization_mcp_server_spaces_system" ON "organization_mcp_server_spaces"
  USING ((SELECT app_rls_bypass()));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "organization_mcp_server_spaces" TO rakazo_app;
  END IF;
END $$;

-- A limited server is reachable only from its chosen Spaces.
ALTER POLICY mcp_servers_organization ON "mcp_servers"
  USING (
    "organizationId" IS NOT NULL
    AND app_organization_item("organizationId")
    AND (
      "organizationWide"
      OR EXISTS (
        SELECT 1 FROM "organization_mcp_server_spaces" a
        WHERE a."serverId" = "mcp_servers"."id"
          AND a."spaceId" = NULLIF(current_setting('app.space_id', true), '')
      )
    )
  );
