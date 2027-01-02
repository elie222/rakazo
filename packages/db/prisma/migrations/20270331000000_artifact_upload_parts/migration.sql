CREATE TABLE "artifact_upload_parts" (
    "id" TEXT NOT NULL,
    "uploadId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "partNumber" INTEGER NOT NULL,
    "storageKey" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "artifact_upload_parts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "artifact_upload_parts_uploadId_partNumber_key" ON "artifact_upload_parts"("uploadId", "partNumber");
CREATE INDEX "artifact_upload_parts_expiresAt_idx" ON "artifact_upload_parts"("expiresAt");
CREATE INDEX "artifact_upload_parts_spaceId_idx" ON "artifact_upload_parts"("spaceId");

ALTER TABLE "artifact_upload_parts" ADD CONSTRAINT "artifact_upload_parts_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "artifact_upload_parts" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "artifact_upload_parts_tenant" ON "artifact_upload_parts"
    USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
CREATE POLICY "artifact_upload_parts_system" ON "artifact_upload_parts"
    USING ((SELECT app_rls_bypass()));
