CREATE TABLE "external_trigger_accounts" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "provider" TEXT NOT NULL,
    "app" TEXT NOT NULL,
    "externalAccountId" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "credentialsCiphertext" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "external_trigger_accounts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "external_trigger_accounts_spaceId_userId_provider_app_exter_key"
    ON "external_trigger_accounts"("spaceId", "userId", "provider", "app", "externalAccountId");
CREATE INDEX "external_trigger_accounts_provider_app_externalAccountId_idx"
    ON "external_trigger_accounts"("provider", "app", "externalAccountId");

CREATE TABLE "external_triggers" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "provider" TEXT NOT NULL,
    "app" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "accountId" TEXT NOT NULL REFERENCES "external_trigger_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "externalId" TEXT NOT NULL,
    "cursor" TEXT,
    "expiresAt" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'active',
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "external_triggers_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "external_triggers_spaceId_userId_provider_app_event_account_key"
    ON "external_triggers"("spaceId", "userId", "provider", "app", "event", "accountId");
CREATE INDEX "external_triggers_status_expiresAt_idx"
    ON "external_triggers"("status", "expiresAt");
CREATE INDEX "external_triggers_provider_app_event_externalId_idx"
    ON "external_triggers"("provider", "app", "event", "externalId");

CREATE TABLE "external_trigger_authorizations" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "provider" TEXT NOT NULL,
    "sessionId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "external_trigger_authorizations_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "external_trigger_authorizations_expiresAt_idx"
    ON "external_trigger_authorizations"("expiresAt");

ALTER TABLE "external_trigger_accounts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "external_triggers" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "external_trigger_authorizations" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "external_trigger_accounts_tenant" ON "external_trigger_accounts"
    USING ("spaceId" = current_setting('app.space_id', true) AND "userId" = current_setting('app.user_id', true));
CREATE POLICY "external_trigger_accounts_system" ON "external_trigger_accounts"
    USING ((SELECT app_rls_bypass()));

CREATE POLICY "external_triggers_tenant" ON "external_triggers"
    USING ("spaceId" = current_setting('app.space_id', true) AND "userId" = current_setting('app.user_id', true));
CREATE POLICY "external_triggers_system" ON "external_triggers"
    USING ((SELECT app_rls_bypass()));

CREATE POLICY "external_trigger_authorizations_tenant" ON "external_trigger_authorizations"
    USING ("spaceId" = current_setting('app.space_id', true) AND "userId" = current_setting('app.user_id', true));
CREATE POLICY "external_trigger_authorizations_system" ON "external_trigger_authorizations"
    USING ((SELECT app_rls_bypass()));
