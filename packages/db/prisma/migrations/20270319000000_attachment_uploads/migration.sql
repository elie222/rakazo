-- Older workers ignore uploads accepted by the new tool.
CREATE TABLE "attachment_uploads" (
    "id" TEXT PRIMARY KEY,
    "runId" TEXT NOT NULL REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "groupId" TEXT,
    "memberUserId" TEXT,
    "version" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "description" TEXT,
    "bytes" BYTEA NOT NULL,
    "sealed" BOOLEAN NOT NULL
);
CREATE INDEX "attachment_uploads_runId_idx" ON "attachment_uploads"("runId");

ALTER TABLE "attachment_uploads" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "attachment_uploads_tenant" ON "attachment_uploads"
    USING (EXISTS (SELECT 1 FROM runs WHERE runs.id = "runId"
        AND runs."spaceId" = NULLIF(current_setting('app.space_id', true), '')));
CREATE POLICY "attachment_uploads_system" ON "attachment_uploads"
    USING ((SELECT app_rls_bypass()));
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "attachment_uploads" TO rakazo_app;
  END IF;
END $$;
