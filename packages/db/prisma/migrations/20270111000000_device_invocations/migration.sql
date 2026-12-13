-- CreateTable
CREATE TABLE "device_grants" (
    "deviceId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "device_grants_pkey" PRIMARY KEY ("deviceId","action")
);

-- CreateTable
CREATE TABLE "device_invocations" (
    "id" TEXT NOT NULL,
    "effectId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "actionVersion" INTEGER NOT NULL,
    "input" JSONB NOT NULL,
    "deadline" TIMESTAMP(3) NOT NULL,
    "phase" TEXT NOT NULL,
    "result" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "device_invocations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "device_invocations_effectId_key" ON "device_invocations"("effectId");

-- CreateIndex
CREATE INDEX "device_invocations_deviceId_phase_idx" ON "device_invocations"("deviceId", "phase");

-- AddForeignKey
ALTER TABLE "device_grants" ADD CONSTRAINT "device_grants_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "user_devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_invocations" ADD CONSTRAINT "device_invocations_effectId_fkey" FOREIGN KEY ("effectId") REFERENCES "external_effects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_invocations" ADD CONSTRAINT "device_invocations_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "user_devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;


ALTER TABLE "device_invocations" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "device_invocations_tenant" ON "device_invocations"
    USING ("spaceId" = current_setting('app.space_id', true) AND "userId" = current_setting('app.user_id', true));
CREATE POLICY "device_invocations_system" ON "device_invocations"
    USING ((SELECT app_rls_bypass()));
