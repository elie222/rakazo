-- Separate API acceptance from signed handset delivery and buffer early status callbacks.
ALTER TABLE "messaging_outbound" ADD COLUMN "provider" TEXT;
ALTER TABLE "messaging_outbound" ADD COLUMN "deliveryStatus" TEXT;
ALTER TABLE "messaging_outbound" ADD COLUMN "deliveryTransport" TEXT;
ALTER TABLE "messaging_outbound" ADD COLUMN "deliveryErrorCode" TEXT;
ALTER TABLE "messaging_outbound" ADD COLUMN "deliveredAt" TIMESTAMP(3);

CREATE TABLE "messaging_delivery_receipts" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "handle" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "transport" TEXT,
    "errorCode" TEXT,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "messaging_delivery_receipts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "messaging_delivery_receipts_provider_handle_key" ON "messaging_delivery_receipts"("provider", "handle");
CREATE INDEX "messaging_delivery_receipts_updatedAt_idx" ON "messaging_delivery_receipts"("updatedAt");

ALTER TABLE "messaging_delivery_receipts" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "messaging_delivery_receipts_system" ON "messaging_delivery_receipts"
    USING ((SELECT app_rls_bypass()));
