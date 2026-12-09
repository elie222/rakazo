ALTER TABLE "plugin_submissions" ADD COLUMN IF NOT EXISTS "endpoint" TEXT;

CREATE INDEX IF NOT EXISTS "plugin_submissions_endpoint_idx" ON "plugin_submissions"("endpoint");
