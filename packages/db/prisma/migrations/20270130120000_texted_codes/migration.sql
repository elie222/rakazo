-- Texted codes: a relay on the person's own device sends in the code a login texted.
-- CreateTable
CREATE TABLE "texted_code_relays" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "keySecretId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "texted_code_relays_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "texted_code_senders" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "sender" TEXT NOT NULL,
    "site" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "texted_code_senders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "texted_code_uses" (
    "id" TEXT NOT NULL,
    "msgRef" TEXT NOT NULL,
    "cardId" TEXT NOT NULL,
    "relayId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "usedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "filledAt" TIMESTAMP(3),

    CONSTRAINT "texted_code_uses_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "texted_code_nonces" (
    "relayId" TEXT NOT NULL,
    "nonce" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "texted_code_nonces_pkey" PRIMARY KEY ("relayId","nonce")
);

-- CreateTable
CREATE TABLE "run_login_fills" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "vaultCredentialId" TEXT NOT NULL,
    "origin" TEXT NOT NULL,
    "filledAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "fields" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "complete" BOOLEAN NOT NULL DEFAULT false,
    "consumedAt" TIMESTAMP(3),
    "executionId" TEXT NOT NULL,
    "combinedFrom" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "computerId" TEXT,

    CONSTRAINT "run_login_fills_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "run_browser_acts" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "executionId" TEXT NOT NULL,
    "kinds" TEXT[],
    "computerId" TEXT,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "run_browser_acts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "texted_code_relays_userId_key" ON "texted_code_relays"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "texted_code_senders_userId_sender_site_key" ON "texted_code_senders"("userId", "sender", "site");

-- CreateIndex
CREATE UNIQUE INDEX "texted_code_uses_msgRef_key" ON "texted_code_uses"("msgRef");

-- CreateIndex
CREATE UNIQUE INDEX "texted_code_uses_cardId_key" ON "texted_code_uses"("cardId");

-- CreateIndex
CREATE INDEX "texted_code_uses_userId_filledAt_idx" ON "texted_code_uses"("userId", "filledAt");

-- CreateIndex
CREATE INDEX "texted_code_uses_usedAt_idx" ON "texted_code_uses"("usedAt");

-- CreateIndex
CREATE INDEX "texted_code_nonces_expiresAt_idx" ON "texted_code_nonces"("expiresAt");

-- CreateIndex
CREATE INDEX "run_login_fills_userId_filledAt_idx" ON "run_login_fills"("userId", "filledAt");

-- CreateIndex
CREATE INDEX "run_login_fills_runId_idx" ON "run_login_fills"("runId");

-- CreateIndex
CREATE INDEX "run_browser_acts_computerId_at_idx" ON "run_browser_acts"("computerId", "at");

-- CreateIndex
CREATE INDEX "run_browser_acts_userId_at_idx" ON "run_browser_acts"("userId", "at");

-- CreateIndex
CREATE UNIQUE INDEX "run_browser_acts_runId_executionId_key" ON "run_browser_acts"("runId", "executionId");

-- AddForeignKey
ALTER TABLE "texted_code_relays" ADD CONSTRAINT "texted_code_relays_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "texted_code_senders" ADD CONSTRAINT "texted_code_senders_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "texted_code_uses" ADD CONSTRAINT "texted_code_uses_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "run_login_fills" ADD CONSTRAINT "run_login_fills_runId_fkey" FOREIGN KEY ("runId") REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "run_browser_acts" ADD CONSTRAINT "run_browser_acts_runId_fkey" FOREIGN KEY ("runId") REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Each person's own rows; nonces only the relay routes (system context) read.
ALTER TABLE "texted_code_relays" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "texted_code_relays_personal" ON "texted_code_relays"
  USING ("userId" = NULLIF(current_setting('app.user_id', true), ''));
CREATE POLICY "texted_code_relays_system" ON "texted_code_relays"
  USING ((SELECT app_rls_bypass()));

ALTER TABLE "texted_code_senders" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "texted_code_senders_personal" ON "texted_code_senders"
  USING ("userId" = NULLIF(current_setting('app.user_id', true), ''));
CREATE POLICY "texted_code_senders_system" ON "texted_code_senders"
  USING ((SELECT app_rls_bypass()));

ALTER TABLE "texted_code_uses" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "texted_code_uses_personal" ON "texted_code_uses"
  USING ("userId" = NULLIF(current_setting('app.user_id', true), ''));
CREATE POLICY "texted_code_uses_system" ON "texted_code_uses"
  USING ((SELECT app_rls_bypass()));

ALTER TABLE "texted_code_nonces" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "texted_code_nonces_system" ON "texted_code_nonces"
  USING ((SELECT app_rls_bypass()));

-- A run's login fills and browser steps, like its secrets, belong to the run's user in its Space.
ALTER TABLE "run_login_fills" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "run_login_fills_tenant" ON "run_login_fills"
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '')
    AND "userId" = NULLIF(current_setting('app.user_id', true), ''));
CREATE POLICY "run_login_fills_system" ON "run_login_fills"
  USING ((SELECT app_rls_bypass()));

ALTER TABLE "run_browser_acts" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "run_browser_acts_tenant" ON "run_browser_acts"
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '')
    AND "userId" = NULLIF(current_setting('app.user_id', true), ''));
CREATE POLICY "run_browser_acts_system" ON "run_browser_acts"
  USING ((SELECT app_rls_bypass()));
