-- Additive: the previous release never reads these tables.
CREATE TABLE "announcements" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "pinned" BOOLEAN NOT NULL DEFAULT false,
    "authorId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "announcements_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "announcement_reads" (
    "userId" TEXT NOT NULL,
    "lastReadAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "announcement_reads_pkey" PRIMARY KEY ("userId")
);

CREATE INDEX "announcements_pinned_createdAt_idx" ON "announcements"("pinned", "createdAt");

ALTER TABLE "announcements" ADD CONSTRAINT "announcements_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "announcement_reads" ADD CONSTRAINT "announcement_reads_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Every signed-in user reads the deployment feed. Writes stay on the system role after the API checks admin.
ALTER TABLE "announcements" ENABLE ROW LEVEL SECURITY;
CREATE POLICY announcements_read ON "announcements"
  FOR SELECT
  USING (NULLIF(current_setting('app.user_id', true), '') IS NOT NULL);
CREATE POLICY announcements_system ON "announcements"
  USING ((SELECT app_rls_bypass()));

-- A user reaches only their own read cursor.
ALTER TABLE "announcement_reads" ENABLE ROW LEVEL SECURITY;
CREATE POLICY announcement_reads_tenant ON "announcement_reads"
  USING ("userId" = NULLIF(current_setting('app.user_id', true), ''));
CREATE POLICY announcement_reads_system ON "announcement_reads"
  USING ((SELECT app_rls_bypass()));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "announcements" TO rakazo_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON "announcement_reads" TO rakazo_app;
  END IF;
END $$;
