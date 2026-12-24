-- The gateway can restrict a login across all current and future Spaces. Existing items have no such restriction.
ALTER TABLE "vault_credentials" ADD COLUMN "providerBotIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
