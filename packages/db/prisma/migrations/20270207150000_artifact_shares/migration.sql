-- Additive: older releases never read or write this table.
CREATE TABLE "artifact_shares" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "rootArtifactId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "secretId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "artifact_shares_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "artifact_shares_rootArtifactId_key" ON "artifact_shares"("rootArtifactId");

CREATE UNIQUE INDEX "artifact_shares_tokenHash_key" ON "artifact_shares"("tokenHash");

CREATE UNIQUE INDEX "artifact_shares_secretId_key" ON "artifact_shares"("secretId");

CREATE INDEX "artifact_shares_spaceId_idx" ON "artifact_shares"("spaceId");

ALTER TABLE "artifact_shares" ADD CONSTRAINT "artifact_shares_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "artifact_shares" ADD CONSTRAINT "artifact_shares_rootArtifactId_fkey" FOREIGN KEY ("rootArtifactId") REFERENCES "artifacts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "artifact_shares" ADD CONSTRAINT "artifact_shares_secretId_fkey" FOREIGN KEY ("secretId") REFERENCES "secrets"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- A link belongs to its Space; the public download is a named system lookup by token hash.
ALTER TABLE "artifact_shares" ENABLE ROW LEVEL SECURITY;
CREATE POLICY artifact_shares_tenant ON "artifact_shares"
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
CREATE POLICY artifact_shares_system ON "artifact_shares"
  USING ((SELECT app_rls_bypass()));
