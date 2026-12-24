-- The gateway can restrict a login across all current and future Spaces. Existing items have no such restriction.
ALTER TABLE "vault_credentials" ADD COLUMN "providerBotIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- Binaries before vault_access_version 2 do not filter on providerBotIds. Hide provider-restricted
-- rows from them on reads and writes, including in a system context, while keeping v1 behavior intact.
ALTER POLICY vault_credentials_access_version ON "vault_credentials"
  USING (
    current_setting('app.vault_access_version', true) = '2'
    OR (
      cardinality("providerBotIds") = 0
      AND (
        current_setting('app.vault_access_version', true) = '1'
        OR ("policy" = 'allow' AND app_vault_item_unrestricted("id"))
      )
    )
  );

-- Also fence shared-collection catalogs from pre-v2 binaries so an older writer cannot strip
-- `sharing` state during a rolling deploy, while unshared catalogs (`credential-provider-catalog:%`)
-- stay readable and writable for the previous release.
ALTER POLICY secrets_vault_access_version ON "secrets"
  USING (
    current_setting('app.vault_access_version', true) = '2'
    OR (
      "kind" NOT LIKE 'credential-provider-shared-catalog:%'
      AND (
        "kind" NOT LIKE 'run-login:%' AND "kind" NOT LIKE 'run-code:%'
        AND "kind" NOT LIKE 'run-code-spent:%' AND "kind" NOT LIKE 'run-secret:%'
        OR current_setting('app.vault_access_version', true) = '1'
        OR app_vault_run_unrestricted("userId", "spaceId")
      )
    )
  );
