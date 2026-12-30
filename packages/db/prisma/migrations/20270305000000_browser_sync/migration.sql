-- Additive: older releases ignore the new browser sync tables.
CREATE TABLE "browser_sync_connections" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "mode" TEXT NOT NULL DEFAULT 'allowlist',
    "allowedHosts" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "excludedHosts" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "paused" BOOLEAN NOT NULL DEFAULT false,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "pairedAt" TIMESTAMP(3),
    "lastSyncedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "browser_sync_connections_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "browser_sync_connections_id_spaceId_key" UNIQUE ("id", "spaceId"),
    CONSTRAINT "browser_sync_connections_mode_check" CHECK ("mode" IN ('allowlist', 'all')),
    CONSTRAINT "browser_sync_connections_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "browser_sync_connections_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "browser_sync_sites" (
    "id" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "siteKey" TEXT NOT NULL,
    "origin" TEXT NOT NULL,
    "ciphertext" TEXT NOT NULL,
    "cookieCount" INTEGER NOT NULL DEFAULT 0,
    "storageCount" INTEGER NOT NULL DEFAULT 0,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "browser_sync_sites_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "browser_sync_sites_connectionId_spaceId_fkey" FOREIGN KEY ("connectionId", "spaceId") REFERENCES "browser_sync_connections"("id", "spaceId") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "browser_sync_sites_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "browser_sync_connections_tokenHash_key" ON "browser_sync_connections"("tokenHash");
CREATE UNIQUE INDEX "browser_sync_connections_active_space_idx" ON "browser_sync_connections"("spaceId") WHERE "revokedAt" IS NULL;
CREATE INDEX "browser_sync_connections_spaceId_revokedAt_idx" ON "browser_sync_connections"("spaceId", "revokedAt");
CREATE INDEX "browser_sync_connections_userId_revokedAt_idx" ON "browser_sync_connections"("userId", "revokedAt");

CREATE UNIQUE INDEX "browser_sync_sites_connectionId_siteKey_key" ON "browser_sync_sites"("connectionId", "siteKey");
CREATE INDEX "browser_sync_sites_spaceId_connectionId_idx" ON "browser_sync_sites"("spaceId", "connectionId");

ALTER TABLE "browser_sync_connections" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "browser_sync_connections_tenant" ON "browser_sync_connections"
    USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
CREATE POLICY "browser_sync_connections_system" ON "browser_sync_connections"
    USING ((SELECT app_rls_bypass()));

ALTER TABLE "browser_sync_sites" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "browser_sync_sites_tenant" ON "browser_sync_sites"
    USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
CREATE POLICY "browser_sync_sites_system" ON "browser_sync_sites"
    USING ((SELECT app_rls_bypass()));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "browser_sync_connections" TO rakazo_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON "browser_sync_sites" TO rakazo_app;
  END IF;
END $$;
