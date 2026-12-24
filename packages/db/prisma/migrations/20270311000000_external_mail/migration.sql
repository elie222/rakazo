CREATE TABLE "external_mail_accounts" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "spaceId" TEXT NOT NULL REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "credentialId" TEXT NOT NULL UNIQUE REFERENCES "vault_credentials"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "address" TEXT NOT NULL,
  "host" TEXT NOT NULL,
  "smtpHost" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "external_mail_accounts_userId_spaceId_address_key" ON "external_mail_accounts"("userId", "spaceId", "address");
CREATE INDEX "external_mail_accounts_spaceId_idx" ON "external_mail_accounts"("spaceId");
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "external_mail_accounts" TO rakazo_app;
  END IF;
END $$;
ALTER TABLE "external_mail_accounts" ENABLE ROW LEVEL SECURITY;
CREATE POLICY external_mail_accounts_tenant ON "external_mail_accounts"
  USING ("userId" = NULLIF(current_setting('app.user_id', true), '')
    AND "spaceId" = NULLIF(current_setting('app.space_id', true), ''));
CREATE POLICY external_mail_accounts_system ON "external_mail_accounts"
  USING ((SELECT app_rls_bypass()));
