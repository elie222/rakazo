-- CreateTable
CREATE TABLE "sidebar_pins" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "pageId" TEXT,
    "position" DOUBLE PRECISION NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sidebar_pins_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "sidebar_pins_userId_pageId_key" ON "sidebar_pins"("userId", "pageId");

-- CreateIndex
CREATE INDEX "sidebar_pins_spaceId_userId_position_idx" ON "sidebar_pins"("spaceId", "userId", "position");

-- AddForeignKey
ALTER TABLE "sidebar_pins" ADD CONSTRAINT "sidebar_pins_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sidebar_pins" ADD CONSTRAINT "sidebar_pins_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sidebar_pins" ADD CONSTRAINT "sidebar_pins_pageId_fkey" FOREIGN KEY ("pageId") REFERENCES "pages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "sidebar_pins" TO rakazo_app;
  END IF;
END $$;

ALTER TABLE "sidebar_pins" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "sidebar_pins_tenant" ON "sidebar_pins"
    USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '')
      AND "userId" = NULLIF(current_setting('app.user_id', true), ''));
CREATE POLICY "sidebar_pins_system" ON "sidebar_pins"
    USING ((SELECT app_rls_bypass()));

-- Backfill pinned pages into sidebar_pins, preserving pinnedAt order per user and space.
INSERT INTO "sidebar_pins" ("id", "spaceId", "userId", "pageId", "position", "createdAt")
SELECT
    'sp_' || md5(p."id" || ':' || p."userId"),
    p."spaceId",
    p."userId",
    p."id",
    (ROW_NUMBER() OVER (PARTITION BY p."spaceId", p."userId" ORDER BY p."pinnedAt" DESC, p."id" ASC)) * 1024.0,
    p."pinnedAt"
FROM "pages" p
WHERE p."pinnedAt" IS NOT NULL
ON CONFLICT ("userId", "pageId") DO NOTHING;
