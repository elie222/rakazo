-- deferred
-- Replaced by external_triggers_owner_provider_app_event_account_cfg_key so one account
-- can hold multiple subscriptions for the same event with distinct trigger configs.
DROP INDEX CONCURRENTLY IF EXISTS "external_triggers_spaceId_userId_provider_app_event_account_key";
