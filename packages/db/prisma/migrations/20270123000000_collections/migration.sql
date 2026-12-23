-- CreateTable
CREATE TABLE "collections" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "icon" TEXT,
    "iconColor" TEXT,
    "createdByBotId" TEXT,
    "createdByUserId" TEXT,
    "memberUserId" TEXT,
    "kind" TEXT,
    "fields" JSONB NOT NULL,
    "views" JSONB NOT NULL,
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "collections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "collection_records" (
    "id" TEXT NOT NULL,
    "collectionId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "values" JSONB NOT NULL,
    "startsAt" TIMESTAMP(3),
    "endsAt" TIMESTAMP(3),
    "allDay" BOOLEAN NOT NULL DEFAULT false,
    "searchTokens" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "createdByBotId" TEXT,
    "createdByUserId" TEXT,
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "collection_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "collection_record_keys" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "collectionId" TEXT NOT NULL,
    "recordId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "value" TEXT NOT NULL,

    CONSTRAINT "collection_record_keys_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "collection_record_relations" (
    "spaceId" TEXT NOT NULL,
    "fromRecordId" TEXT NOT NULL,
    "fieldId" TEXT NOT NULL,
    "toRecordId" TEXT NOT NULL,

    CONSTRAINT "collection_record_relations_pkey" PRIMARY KEY ("fromRecordId","fieldId","toRecordId")
);

-- CreateTable
CREATE TABLE "collection_record_activities" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "recordId" TEXT NOT NULL,
    "memberUserId" TEXT,
    "kind" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "collection_record_activities_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "sidebar_pins" ADD COLUMN "collectionId" TEXT;

-- CreateIndex
CREATE INDEX "collections_spaceId_archivedAt_updatedAt_idx" ON "collections"("spaceId", "archivedAt", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "collections_spaceId_kind_memberUserId_key" ON "collections" ("spaceId", "kind", "memberUserId") NULLS NOT DISTINCT WHERE "kind" IS NOT NULL;

-- CreateIndex
CREATE INDEX "collection_records_collectionId_archivedAt_updatedAt_idx" ON "collection_records"("collectionId", "archivedAt", "updatedAt");

-- CreateIndex
CREATE INDEX "collection_records_spaceId_startsAt_idx" ON "collection_records"("spaceId", "startsAt");

-- CreateIndex
CREATE UNIQUE INDEX "collection_record_keys_collectionId_kind_value_key" ON "collection_record_keys"("collectionId", "kind", "value");

-- CreateIndex
CREATE INDEX "collection_record_keys_spaceId_kind_value_idx" ON "collection_record_keys"("spaceId", "kind", "value");

-- CreateIndex
CREATE INDEX "collection_record_keys_recordId_idx" ON "collection_record_keys"("recordId");

-- CreateIndex
CREATE INDEX "collection_record_relations_toRecordId_idx" ON "collection_record_relations"("toRecordId");

-- CreateIndex
CREATE UNIQUE INDEX "collection_record_activities_recordId_kind_sourceId_key" ON "collection_record_activities"("recordId", "kind", "sourceId");

-- CreateIndex
CREATE INDEX "collection_record_activities_recordId_occurredAt_idx" ON "collection_record_activities"("recordId", "occurredAt");

-- CreateIndex
CREATE UNIQUE INDEX "sidebar_pins_userId_collectionId_key" ON "sidebar_pins"("userId", "collectionId");

-- AddForeignKey
ALTER TABLE "collections" ADD CONSTRAINT "collections_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "collections" ADD CONSTRAINT "collections_createdByBotId_fkey" FOREIGN KEY ("createdByBotId") REFERENCES "bots"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "collections" ADD CONSTRAINT "collections_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "collection_records" ADD CONSTRAINT "collection_records_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "collections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "collection_records" ADD CONSTRAINT "collection_records_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "collection_records" ADD CONSTRAINT "collection_records_createdByBotId_fkey" FOREIGN KEY ("createdByBotId") REFERENCES "bots"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "collection_records" ADD CONSTRAINT "collection_records_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "collection_record_keys" ADD CONSTRAINT "collection_record_keys_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "collection_record_keys" ADD CONSTRAINT "collection_record_keys_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "collections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "collection_record_keys" ADD CONSTRAINT "collection_record_keys_recordId_fkey" FOREIGN KEY ("recordId") REFERENCES "collection_records"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "collection_record_relations" ADD CONSTRAINT "collection_record_relations_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "collection_record_relations" ADD CONSTRAINT "collection_record_relations_fromRecordId_fkey" FOREIGN KEY ("fromRecordId") REFERENCES "collection_records"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "collection_record_relations" ADD CONSTRAINT "collection_record_relations_toRecordId_fkey" FOREIGN KEY ("toRecordId") REFERENCES "collection_records"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "collection_record_activities" ADD CONSTRAINT "collection_record_activities_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "collection_record_activities" ADD CONSTRAINT "collection_record_activities_recordId_fkey" FOREIGN KEY ("recordId") REFERENCES "collection_records"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sidebar_pins" ADD CONSTRAINT "sidebar_pins_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "collections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CheckConstraint
ALTER TABLE "sidebar_pins" ADD CONSTRAINT "sidebar_pins_target_xor_check" CHECK (("pageId" IS NOT NULL) <> ("collectionId" IS NOT NULL));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "collections" TO rakazo_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON "collection_records" TO rakazo_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON "collection_record_keys" TO rakazo_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON "collection_record_relations" TO rakazo_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON "collection_record_activities" TO rakazo_app;
  END IF;
END $$;

ALTER TABLE "collections" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "collections_tenant" ON "collections"
    USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '')
      AND ("memberUserId" IS NULL
        OR "memberUserId" = NULLIF(current_setting('app.user_id', true), '')));
CREATE POLICY "collections_system" ON "collections"
    USING ((SELECT app_rls_bypass()));

ALTER TABLE "collection_records" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "collection_records_tenant" ON "collection_records"
    USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '')
      AND EXISTS (
        SELECT 1 FROM "collections" c
        WHERE c."id" = "collection_records"."collectionId"
          AND c."spaceId" = "collection_records"."spaceId"
          AND (c."memberUserId" IS NULL
            OR c."memberUserId" = NULLIF(current_setting('app.user_id', true), ''))
      ));
CREATE POLICY "collection_records_system" ON "collection_records"
    USING ((SELECT app_rls_bypass()));

ALTER TABLE "collection_record_keys" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "collection_record_keys_tenant" ON "collection_record_keys"
    USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '')
      AND EXISTS (
        SELECT 1 FROM "collection_records" r
        JOIN "collections" c ON c."id" = r."collectionId" AND c."spaceId" = r."spaceId"
        WHERE r."id" = "collection_record_keys"."recordId"
          AND r."collectionId" = "collection_record_keys"."collectionId"
          AND r."spaceId" = "collection_record_keys"."spaceId"
          AND (c."memberUserId" IS NULL
            OR c."memberUserId" = NULLIF(current_setting('app.user_id', true), ''))
      ));
CREATE POLICY "collection_record_keys_system" ON "collection_record_keys"
    USING ((SELECT app_rls_bypass()));

ALTER TABLE "collection_record_relations" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "collection_record_relations_tenant" ON "collection_record_relations"
    USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '')
      AND EXISTS (
        SELECT 1 FROM "collection_records" r
        JOIN "collections" c ON c."id" = r."collectionId" AND c."spaceId" = r."spaceId"
        WHERE r."id" = "collection_record_relations"."fromRecordId"
          AND r."spaceId" = "collection_record_relations"."spaceId"
          AND (c."memberUserId" IS NULL
            OR c."memberUserId" = NULLIF(current_setting('app.user_id', true), ''))
      )
      AND EXISTS (
        SELECT 1 FROM "collection_records" r
        JOIN "collections" c ON c."id" = r."collectionId" AND c."spaceId" = r."spaceId"
        WHERE r."id" = "collection_record_relations"."toRecordId"
          AND r."spaceId" = "collection_record_relations"."spaceId"
          AND (c."memberUserId" IS NULL
            OR c."memberUserId" = NULLIF(current_setting('app.user_id', true), ''))
      ));
CREATE POLICY "collection_record_relations_system" ON "collection_record_relations"
    USING ((SELECT app_rls_bypass()));

ALTER TABLE "collection_record_activities" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "collection_record_activities_tenant" ON "collection_record_activities"
    USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '')
      AND ("memberUserId" IS NULL
        OR "memberUserId" = NULLIF(current_setting('app.user_id', true), ''))
      AND EXISTS (
        SELECT 1 FROM "collection_records" r
        JOIN "collections" c ON c."id" = r."collectionId" AND c."spaceId" = r."spaceId"
        WHERE r."id" = "collection_record_activities"."recordId"
          AND r."spaceId" = "collection_record_activities"."spaceId"
          AND (c."memberUserId" IS NULL
            OR c."memberUserId" = NULLIF(current_setting('app.user_id', true), ''))
      ));
CREATE POLICY "collection_record_activities_system" ON "collection_record_activities"
    USING ((SELECT app_rls_bypass()));
