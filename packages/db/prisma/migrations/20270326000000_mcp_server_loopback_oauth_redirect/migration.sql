-- Additive column with default so the previous release keeps working during deploys.
ALTER TABLE "mcp_servers" ADD COLUMN "loopbackOAuthRedirect" BOOLEAN NOT NULL DEFAULT false;
