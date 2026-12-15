-- CreateTable
CREATE TABLE "dev_sandbox_templates" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "createdByBotId" TEXT,
    "createdByUserId" TEXT,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "kind" TEXT NOT NULL,
    "providerRef" TEXT NOT NULL,
    "ownConnection" BOOLEAN NOT NULL DEFAULT false,
    "connectionUserId" TEXT,
    "defaultSize" TEXT NOT NULL DEFAULT 'small',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "dev_sandbox_templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dev_sandboxes" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "threadId" TEXT,
    "name" TEXT,
    "templateId" TEXT,
    "kind" TEXT NOT NULL,
    "providerRef" TEXT,
    "size" TEXT NOT NULL DEFAULT 'small',
    "ownConnection" BOOLEAN NOT NULL DEFAULT false,
    "connectionUserId" TEXT,
    "state" TEXT NOT NULL DEFAULT 'provisioning',
    "activeOperations" INTEGER NOT NULL DEFAULT 0,
    "busyUntil" TIMESTAMP(3),
    "runningSince" TIMESTAMP(3),
    "lastUsedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "dev_sandboxes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "dev_sandbox_templates_spaceId_name_key" ON "dev_sandbox_templates"("spaceId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "dev_sandbox_templates_kind_providerRef_key" ON "dev_sandbox_templates"("kind", "providerRef");

-- CreateIndex
CREATE INDEX "dev_sandbox_templates_spaceId_kind_idx" ON "dev_sandbox_templates"("spaceId", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "dev_sandboxes_kind_providerRef_key" ON "dev_sandboxes"("kind", "providerRef");

-- CreateIndex
CREATE INDEX "dev_sandboxes_spaceId_state_idx" ON "dev_sandboxes"("spaceId", "state");

-- CreateIndex
CREATE INDEX "dev_sandboxes_botId_state_idx" ON "dev_sandboxes"("botId", "state");

-- CreateIndex
CREATE INDEX "dev_sandboxes_state_expiresAt_idx" ON "dev_sandboxes"("state", "expiresAt");

-- AddForeignKey
ALTER TABLE "dev_sandbox_templates" ADD CONSTRAINT "dev_sandbox_templates_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dev_sandbox_templates" ADD CONSTRAINT "dev_sandbox_templates_createdByBotId_fkey" FOREIGN KEY ("createdByBotId") REFERENCES "bots"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dev_sandboxes" ADD CONSTRAINT "dev_sandboxes_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dev_sandboxes" ADD CONSTRAINT "dev_sandboxes_botId_fkey" FOREIGN KEY ("botId") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dev_sandboxes" ADD CONSTRAINT "dev_sandboxes_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "dev_sandbox_templates"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "dev_sandbox_templates" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "dev_sandbox_templates_tenant" ON "dev_sandbox_templates"
    USING ("spaceId" = current_setting('app.space_id', true));
CREATE POLICY "dev_sandbox_templates_system" ON "dev_sandbox_templates"
    USING ((SELECT app_rls_bypass()));

ALTER TABLE "dev_sandboxes" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "dev_sandboxes_tenant" ON "dev_sandboxes"
    USING ("spaceId" = current_setting('app.space_id', true));
CREATE POLICY "dev_sandboxes_system" ON "dev_sandboxes"
    USING ((SELECT app_rls_bypass()));
