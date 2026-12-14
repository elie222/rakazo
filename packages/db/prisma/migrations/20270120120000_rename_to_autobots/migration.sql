-- This fork renamed itself from Rakazo to Autobots. Rename the database objects that carry
-- the old name. Renames keep grants, policies and rows, which refer to objects by OID.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app')
    AND NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'autobots_app') THEN
    ALTER ROLE rakazo_app RENAME TO autobots_app;
  END IF;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE WARNING 'Cannot rename role rakazo_app to autobots_app (the migration role lacks CREATEROLE). Rename it yourself; until then pnpm db:migrate creates autobots_app and grants it.';
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'rakazo_private') THEN
    ALTER SCHEMA rakazo_private RENAME TO autobots_private;
  END IF;
END $$;

-- The function body names the schema as text, so it does not follow the rename.
CREATE OR REPLACE FUNCTION app_rls_bypass() RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT coalesce(current_setting('app.rls_bypass', true) = 'on', false) AND (
      NOT EXISTS (SELECT 1 FROM autobots_private.rls_bypass_keys)
      OR EXISTS (
        SELECT 1 FROM autobots_private.rls_bypass_keys
        WHERE digest = sha256(convert_to(coalesce(current_setting('app.rls_bypass_key', true), ''), 'UTF8'))
      )
    )
  $$;

-- The server now listens on autobots_events.
CREATE OR REPLACE FUNCTION signal_lease_topic(topic text) RETURNS void
LANGUAGE sql AS $signal$
  SELECT pg_notify('autobots_events', json_build_object('topic', topic, 'payload', '')::text);
$signal$;

UPDATE "bots" SET "avatarSet" = 'autobots' WHERE "avatarSet" = 'rakazo';
UPDATE "user" SET "botAvatarSet" = 'autobots' WHERE "botAvatarSet" = 'rakazo';
