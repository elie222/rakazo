ALTER TABLE "external_triggers" ADD COLUMN "configHash" TEXT NOT NULL DEFAULT '';
ALTER TABLE "external_triggers" ADD COLUMN "config" JSONB;

CREATE UNIQUE INDEX "external_triggers_owner_provider_app_event_account_cfg_key"
    ON "external_triggers"("spaceId", "userId", "provider", "app", "event", "accountId", "configHash");
