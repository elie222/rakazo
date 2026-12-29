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

-- A connection with a shared-collection catalog belongs to v2+. Hide its connection and catalog
-- rows from pre-v2 binaries so they never refresh, mirror, or fill it, while unshared providers
-- keep working unchanged. SECURITY DEFINER avoids recursion through the policy on `secrets`.
CREATE FUNCTION app_provider_secret_unshared(owner_id text, secret_kind text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT secret_kind NOT LIKE 'credential-provider-shared-catalog:%'
      AND (
        (secret_kind NOT LIKE 'credential-provider:%'
          AND secret_kind NOT LIKE 'credential-provider-catalog:%')
        OR NOT EXISTS (
          SELECT 1 FROM public.secrets s
          WHERE s."userId" = owner_id
            AND s."spaceId" IS NULL
            AND s."kind" = 'credential-provider-shared-catalog:' ||
              CASE
                WHEN secret_kind LIKE 'credential-provider-catalog:%'
                  THEN substr(secret_kind, length('credential-provider-catalog:') + 1)
                ELSE substr(secret_kind, length('credential-provider:') + 1)
              END
            AND (public.app_rls_bypass()
              OR s."userId" = NULLIF(current_setting('app.user_id', true), ''))
        )
      )
  $$;

REVOKE EXECUTE ON FUNCTION app_provider_secret_unshared(text, text) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN
    GRANT EXECUTE ON FUNCTION app_provider_secret_unshared(text, text) TO rakazo_app;
  END IF;
END $$;

ALTER POLICY secrets_vault_access_version ON "secrets"
  USING (
    current_setting('app.vault_access_version', true) = '2'
    OR (
      app_provider_secret_unshared("userId", "kind")
      AND (
        "kind" NOT LIKE 'run-login:%' AND "kind" NOT LIKE 'run-code:%'
        AND "kind" NOT LIKE 'run-code-spent:%' AND "kind" NOT LIKE 'run-secret:%'
        OR current_setting('app.vault_access_version', true) = '1'
        OR app_vault_run_unrestricted("userId", "spaceId")
      )
    )
  );
