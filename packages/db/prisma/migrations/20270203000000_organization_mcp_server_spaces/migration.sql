-- An organization's admins can limit its MCP server to chosen Spaces. Additive: existing servers
-- keep "inChosenSpaces" false and so still reach every Space of their organization, which is all
-- the previous release knows. The flag, not an empty list, marks a limited server, so deleting
-- its last chosen Space leaves it in none rather than in every Space.
ALTER TABLE "mcp_servers" ADD COLUMN "inChosenSpaces" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "organization_mcp_server_spaces" (
  "serverId" TEXT NOT NULL,
  "spaceId" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  CONSTRAINT "organization_mcp_server_spaces_pkey" PRIMARY KEY ("serverId", "spaceId"),
  CONSTRAINT "organization_mcp_server_spaces_serverId_fkey" FOREIGN KEY ("serverId")
    REFERENCES "mcp_servers"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "organization_mcp_server_spaces_spaceId_fkey" FOREIGN KEY ("spaceId")
    REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "organization_mcp_server_spaces_spaceId_idx" ON "organization_mcp_server_spaces"("spaceId");

-- Every member who reaches the organization's servers reads where they are available.
ALTER TABLE "organization_mcp_server_spaces" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "organization_mcp_server_spaces_tenant" ON "organization_mcp_server_spaces"
  USING (app_organization_item("organizationId"));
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
      NOT "inChosenSpaces"
      OR EXISTS (
        SELECT 1 FROM "organization_mcp_server_spaces" a
        WHERE a."serverId" = "mcp_servers"."id"
          AND a."spaceId" = NULLIF(current_setting('app.space_id', true), '')
      )
    )
  );
