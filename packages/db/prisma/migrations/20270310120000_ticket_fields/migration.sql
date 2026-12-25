-- CreateTable
CREATE TABLE "ticket_fields" (
    "id" TEXT NOT NULL,
    "boardId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "required" BOOLEAN NOT NULL DEFAULT false,
    "choices" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ticket_fields_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ticket_field_values" (
    "ticketId" TEXT NOT NULL,
    "fieldId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "textValue" TEXT,
    "numberValue" DOUBLE PRECISION,
    "dateValue" DATE,

    CONSTRAINT "ticket_field_values_pkey" PRIMARY KEY ("ticketId","fieldId")
);

-- CreateIndex
CREATE UNIQUE INDEX "ticket_fields_boardId_name_key" ON "ticket_fields"("boardId", "name");

-- CreateIndex
CREATE INDEX "ticket_field_values_fieldId_idx" ON "ticket_field_values"("fieldId");

-- CreateIndex
CREATE INDEX "ticket_fields_spaceId_idx" ON "ticket_fields"("spaceId");

-- CreateIndex
CREATE INDEX "ticket_field_values_spaceId_idx" ON "ticket_field_values"("spaceId");

-- AddForeignKey
ALTER TABLE "ticket_fields" ADD CONSTRAINT "ticket_fields_boardId_fkey" FOREIGN KEY ("boardId") REFERENCES "boards"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ticket_fields" ADD CONSTRAINT "ticket_fields_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ticket_field_values" ADD CONSTRAINT "ticket_field_values_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ticket_field_values" ADD CONSTRAINT "ticket_field_values_fieldId_fkey" FOREIGN KEY ("fieldId") REFERENCES "ticket_fields"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ticket_field_values" ADD CONSTRAINT "ticket_field_values_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ticket_fields" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "ticket_fields_tenant" ON "ticket_fields"
    USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
CREATE POLICY "ticket_fields_system" ON "ticket_fields"
    USING ((SELECT app_rls_bypass()));

ALTER TABLE "ticket_field_values" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "ticket_field_values_tenant" ON "ticket_field_values"
    USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
CREATE POLICY "ticket_field_values_system" ON "ticket_field_values"
    USING ((SELECT app_rls_bypass()));
