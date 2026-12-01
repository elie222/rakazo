-- Prisma sends each statement separately. One block rolls all DDL back on a lock conflict.
DO $migration$
BEGIN
ALTER TABLE desktop_action_v1_grants DROP CONSTRAINT desktop_action_v1_grants_action_check,
  ADD CONSTRAINT desktop_action_v1_grants_action_check CHECK (action IN ('user_computer_act','user_computer_shell')),
  ADD CONSTRAINT desktop_action_real_revision CHECK (revision <> '00000000-0000-0000-0000-000000000000'::uuid) NOT VALID;
ALTER TABLE external_effects DROP CONSTRAINT desktop_action_effect_kind,
  ADD CONSTRAINT desktop_action_effect_kind CHECK (
    "desktopActionGrantRevision" IS NULL OR kind IN ('user_computer_act','user_computer_shell')
  ) NOT VALID;

-- Both write tools share one route per device, but each has its own grant. An API
-- deployed before shell support still sees a disabled act row on a shell-only pairing.
-- The nil revision matches DESKTOP_WRITE_UNGRANTED_REVISION in the admission code.
-- This compatibility row cannot confer authority and never changes the owner's grants.
CREATE OR REPLACE VIEW desktop_v1_grants WITH (security_invoker = true) AS
  SELECT "deviceId", 'user_computer_observe'::text AS action, "sessionId", "credentialDigest", revision, allowed
    FROM desktop_observe_v1_grants
  UNION ALL
  SELECT "deviceId", action, "sessionId", "credentialDigest", revision, allowed FROM desktop_action_v1_grants
  UNION ALL
  SELECT g."deviceId", CASE g.action WHEN 'user_computer_act' THEN 'user_computer_shell' ELSE 'user_computer_act' END,
         g."sessionId", g."credentialDigest", '00000000-0000-0000-0000-000000000000'::uuid, false
    FROM desktop_action_v1_grants g WHERE NOT EXISTS (
      SELECT 1 FROM desktop_action_v1_grants sibling WHERE sibling."deviceId" = g."deviceId" AND sibling.action <> g.action
    );

-- Keep the original act advisory lock key across a rolling deployment.
CREATE OR REPLACE FUNCTION lock_desktop_action_route(owner_id text, action_name text) RETURNS void
LANGUAGE sql VOLATILE STRICT AS $$
  SELECT pg_advisory_xact_lock(hashtext('desktop-action-route:' ||
    CASE WHEN action_name = 'user_computer_shell' THEN 'user_computer_act' ELSE action_name END), hashtext(owner_id));
$$;

CREATE FUNCTION desktop_write_in_flight(owner_id text, device_id text) RETURNS boolean
LANGUAGE sql STABLE STRICT AS $$
  SELECT EXISTS (SELECT 1 FROM external_effects e JOIN runs r ON r.id = e."runId" AND r."spaceId" = e."spaceId"
    WHERE r."userId" = owner_id AND e.kind IN ('user_computer_act','user_computer_shell') AND e.status = 'executing'
      AND e."desktopActionGrantRevision" IS NULL AND desktop_legacy_targets(e.request, device_id));
$$;

-- Old act-only API versions can still enroll a write action. Extend that writer's
-- in-flight check to shell inside the database, under the same route lock.
CREATE FUNCTION guard_desktop_write_enrollment() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE owner_id text;
BEGIN
  SELECT d."userId" INTO owner_id FROM user_devices d WHERE d.id = NEW."deviceId";
  PERFORM lock_desktop_action_route(owner_id, NEW.action);
  IF NEW.allowed AND desktop_write_in_flight(owner_id, NEW."deviceId")
  THEN RAISE EXCEPTION 'A desktop action is still running'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_desktop_write_enrollment BEFORE INSERT OR UPDATE ON desktop_action_v1_grants
  FOR EACH ROW EXECUTE FUNCTION guard_desktop_write_enrollment();

CREATE OR REPLACE FUNCTION guard_legacy_desktop_action() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE owner_id text;
BEGIN
  SELECT r."userId" INTO owner_id FROM public.runs r WHERE r.id = NEW."runId" AND r."spaceId" = NEW."spaceId";
  PERFORM public.lock_desktop_action_route(owner_id, NEW.kind);
  IF EXISTS (
    SELECT 1 FROM public.user_devices d JOIN public.desktop_action_v1_grants g ON g."deviceId" = d.id
    WHERE d."userId" = owner_id AND d."revokedAt" IS NULL
      AND public.desktop_legacy_targets(NEW.request, d.id)
  ) THEN RAISE EXCEPTION 'Enrolled desktop action requires an explicitly bound invocation'; END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER guard_legacy_desktop_action ON external_effects;
CREATE TRIGGER guard_legacy_desktop_action BEFORE INSERT OR UPDATE OF status, request, kind ON external_effects
  FOR EACH ROW WHEN (NEW.kind IN ('user_computer_act','user_computer_shell') AND NEW."desktopActionGrantRevision" IS NULL AND NEW."desktopObserveGrantRevision" IS NULL
    AND NEW.status IN ('intended','approved','executing') AND (NEW.request->>'computerId') IS DISTINCT FROM 'this-computer')
  EXECUTE FUNCTION guard_legacy_desktop_action();
REVOKE ALL ON FUNCTION guard_legacy_desktop_action() FROM PUBLIC;

ALTER TABLE device_invocations DROP CONSTRAINT device_invocations_action_binding,
  ADD CONSTRAINT device_invocations_action_binding CHECK (
    (action = 'android.app_usage.today' AND "packageName" IS NOT NULL AND
      "desktopApp" IS NULL AND "desktopQuery" IS NULL AND "desktopRequestDigest" IS NULL AND
      "desktopGrantEpoch" IS NULL AND "desktopLeaseOwner" IS NULL AND "desktopLeaseFence" IS NULL AND "desktopReceivedAt" IS NULL)
    OR ("packageName" IS NULL AND "desktopGrantEpoch" IS NOT NULL AND "desktopLeaseOwner" IS NOT NULL AND
      length("desktopLeaseOwner") > 0 AND "desktopLeaseFence" IS NOT NULL AND "desktopLeaseFence" > 0 AND
      ("desktopReceivedAt" IS NULL OR phase IN ('claimed','uncertain')) AND
      (CASE WHEN action = 'user_computer_shell' THEN "desktopApp" IS NULL
            ELSE "desktopApp" IS NOT NULL AND length("desktopApp") BETWEEN 1 AND 60 END) AND
      (CASE WHEN action = 'user_computer_observe' THEN "desktopRequestDigest" IS NULL AND
          ("desktopQuery" IS NULL OR length("desktopQuery") BETWEEN 1 AND 200)
        ELSE action IN ('user_computer_act','user_computer_shell') AND "desktopQuery" IS NULL AND
          "desktopRequestDigest" IS NOT NULL AND octet_length("desktopRequestDigest") = 32 END))
  ) NOT VALID;

CREATE OR REPLACE FUNCTION device_invocation_matches(i device_invocations, e external_effects) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE i.action
    WHEN 'android.app_usage.today' THEN e."desktopObserveGrantRevision" IS NULL AND e."desktopActionGrantRevision" IS NULL AND
      e.request = jsonb_build_object('deviceId', i."deviceId", 'action', i.action, 'version', i."actionVersion",
                                    'input', jsonb_build_object('packageName', i."packageName"))
    WHEN 'user_computer_observe' THEN e."desktopObserveGrantRevision" = i."desktopGrantEpoch" AND
      e.request = jsonb_strip_nulls(jsonb_build_object('computerId', i."deviceId", 'app', i."desktopApp", 'query', i."desktopQuery"))
    WHEN 'user_computer_act' THEN e."desktopActionGrantRevision" = i."desktopGrantEpoch" AND
      e.request->>'computerId' = i."deviceId" AND e.request->>'app' = i."desktopApp" AND
      jsonb_typeof(e.request->'actions') = 'array' AND desktop_request_digest(e.request) = i."desktopRequestDigest"
    WHEN 'user_computer_shell' THEN e."desktopActionGrantRevision" = i."desktopGrantEpoch" AND
      e.request->>'computerId' = i."deviceId" AND jsonb_typeof(e.request->'command') = 'string' AND
      jsonb_typeof(e.request->'timeoutMs') = 'number' AND desktop_request_digest(e.request) = i."desktopRequestDigest"
    ELSE false
  END;
$$;

CREATE OR REPLACE FUNCTION arm_device_invocation_expiry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- At transaction end the independent approval owner must have claimed the exact effect.
  -- A missing queue or failed add_job must roll the effect and invocation back together.
  IF NOT EXISTS (
    SELECT 1 FROM device_invocations i
      JOIN external_effects e ON e.id = i."effectId" AND e."runId" = i."runId" AND e."spaceId" = i."spaceId"
      JOIN runs r ON r.id = i."runId" AND r."userId" = i."userId" AND r."spaceId" = i."spaceId"
      JOIN user_devices d ON d.id = i."deviceId" AND d."userId" = i."userId"
      WHERE i.id = NEW.id AND i.phase = 'queued' AND e.status = 'executing' AND e.kind = i.action
        AND device_invocation_matches(i, e)
        AND (i."desktopRequestDigest" IS NULL OR desktop_owner_approved_action(r,e))
        AND (i."desktopGrantEpoch" IS NULL OR EXISTS (
          SELECT 1 FROM desktop_v1_grants g
            JOIN "session" s ON s.id = g."sessionId" AND s."userId" = i."userId"
            JOIN "user" u ON u.id = s."userId"
          WHERE g."deviceId" = d.id AND g.action = i.action AND g.allowed AND g.revision = i."desktopGrantEpoch"
            AND g."sessionId" = d."sessionId" AND g."credentialDigest" = d."tokenHash"
            AND d."revokedAt" IS NULL AND (d.platform IN ('win32','darwin') OR (d.platform = 'linux' AND i.action = 'user_computer_shell')) AND u."deactivatedAt" IS NULL
            AND s."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
        ))
  ) THEN RAISE EXCEPTION 'Device invocation requires an atomic effect claim with its original binding'; END IF;
  PERFORM graphile_worker.add_job(
    CASE WHEN NEW.action = 'user_computer_shell' THEN 'device.invocation-expire.v4'
         WHEN NEW."desktopRequestDigest" IS NOT NULL THEN 'device.invocation-expire.v3'
         WHEN NEW.action = 'user_computer_observe' THEN 'device.invocation-expire.v2'
         ELSE 'device.invocation-expire' END, json_build_object('invocationId', NEW.id),
    run_at => NEW.deadline, job_key => 'device.invocation-expire:' || NEW.id);
  RETURN NULL;
END;
$$;
END;
$migration$;
