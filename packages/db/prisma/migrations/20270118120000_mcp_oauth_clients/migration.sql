-- Additive: the previous release never reads this table or column.
CREATE TABLE "mcp_oauth_clients" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "authorizationServer" TEXT,
    "secretId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "mcp_oauth_clients_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "mcp_servers" ADD COLUMN "oauthClientRefId" TEXT;

CREATE INDEX "mcp_oauth_clients_userId_idx" ON "mcp_oauth_clients"("userId");

CREATE INDEX "mcp_servers_oauthClientRefId_idx" ON "mcp_servers"("oauthClientRefId");

ALTER TABLE "mcp_oauth_clients" ADD CONSTRAINT "mcp_oauth_clients_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "mcp_oauth_clients" ADD CONSTRAINT "mcp_oauth_clients_secretId_fkey" FOREIGN KEY ("secretId") REFERENCES "secrets"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "mcp_servers" ADD CONSTRAINT "mcp_servers_oauthClientRefId_fkey" FOREIGN KEY ("oauthClientRefId") REFERENCES "mcp_oauth_clients"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Same user-scoped policies as trusted_link_sites / user_model_credentials.
ALTER TABLE "mcp_oauth_clients" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "mcp_oauth_clients_tenant" ON "mcp_oauth_clients"
  USING ("userId" = NULLIF(current_setting('app.user_id', true), ''));
CREATE POLICY "mcp_oauth_clients_system" ON "mcp_oauth_clients"
  USING ((SELECT app_rls_bypass()));
