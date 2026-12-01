-- A shared observation records the grant in effect when its intent was created.
-- Legacy effects leave it null; a later enrollment cannot convert their approval.
-- Existing rows receive NULL by construction. Enforce new writes without scanning old effects.
ALTER TABLE external_effects ADD COLUMN "desktopObserveGrantRevision" UUID,
  ADD CONSTRAINT desktop_observe_effect_kind CHECK (
    "desktopObserveGrantRevision" IS NULL OR kind = 'user_computer_observe'
  ) NOT VALID;

CREATE FUNCTION guard_desktop_observe_effect() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."desktopObserveGrantRevision" IS DISTINCT FROM OLD."desktopObserveGrantRevision"
    OR (OLD."desktopObserveGrantRevision" IS NOT NULL AND
      (NEW.request IS DISTINCT FROM OLD.request OR NEW.kind IS DISTINCT FROM OLD.kind))
  THEN RAISE EXCEPTION 'Cannot change the original desktop observation binding'; END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER guard_desktop_observe_effect BEFORE UPDATE OF "desktopObserveGrantRevision", request, kind
  ON external_effects FOR EACH ROW EXECUTE FUNCTION guard_desktop_observe_effect();

-- Previous clients can continue writing Android v1 rows with the original columns.
ALTER TABLE device_invocations
  ADD COLUMN "desktopApp" TEXT,
  ADD COLUMN "desktopQuery" TEXT,
  ADD COLUMN "desktopGrantEpoch" UUID,
  ADD COLUMN "desktopLeaseOwner" TEXT,
  ADD COLUMN "desktopLeaseFence" INTEGER,
  ADD COLUMN "desktopReceivedAt" TIMESTAMPTZ(3),
  ALTER COLUMN "packageName" DROP NOT NULL,
  DROP CONSTRAINT device_invocations_action_check,
  ADD CONSTRAINT device_invocations_action_binding CHECK (
    (action = 'android.app_usage.today' AND "packageName" IS NOT NULL AND
      "desktopApp" IS NULL AND "desktopQuery" IS NULL AND "desktopGrantEpoch" IS NULL AND
      "desktopLeaseOwner" IS NULL AND "desktopLeaseFence" IS NULL AND "desktopReceivedAt" IS NULL)
    OR (action = 'user_computer_observe' AND "packageName" IS NULL AND
      "desktopApp" IS NOT NULL AND length("desktopApp") BETWEEN 1 AND 60 AND
      ("desktopQuery" IS NULL OR length("desktopQuery") BETWEEN 1 AND 200) AND
      "desktopGrantEpoch" IS NOT NULL AND "desktopLeaseOwner" IS NOT NULL AND length("desktopLeaseOwner") > 0 AND
      "desktopLeaseFence" IS NOT NULL AND "desktopLeaseFence" > 0 AND
      ("desktopReceivedAt" IS NULL OR phase IN ('claimed','uncertain')))
  );

CREATE FUNCTION device_invocation_matches(i device_invocations, e external_effects) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT e."desktopObserveGrantRevision" IS NOT DISTINCT FROM i."desktopGrantEpoch" AND e.request = CASE i.action
    WHEN 'android.app_usage.today' THEN jsonb_build_object(
      'deviceId', i."deviceId", 'action', i.action, 'version', i."actionVersion",
      'input', jsonb_build_object('packageName', i."packageName"))
    WHEN 'user_computer_observe' THEN jsonb_strip_nulls(jsonb_build_object(
      'computerId', i."deviceId", 'app', i."desktopApp", 'query', i."desktopQuery"))
  END;
$$;

CREATE OR REPLACE FUNCTION guard_device_invocation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.phase <> 'queued' THEN
      RAISE EXCEPTION 'A new device invocation must be queued';
    END IF;
    -- Never adopt a previously executing effect: its operation might already have run.
    PERFORM e.id FROM external_effects e
      JOIN runs r ON r.id = e."runId" AND r."spaceId" = e."spaceId"
      JOIN user_devices d ON d.id = NEW."deviceId" AND d."userId" = r."userId"
      WHERE e.id = NEW."effectId" AND e.status = 'approved'
        AND e."spaceId" = NEW."spaceId" AND r.id = NEW."runId" AND r."userId" = NEW."userId"
      FOR UPDATE OF e FOR SHARE OF r,d;
    IF NOT FOUND THEN RAISE EXCEPTION 'Missing matching approved device effect'; END IF;
  ELSE
    IF (to_jsonb(NEW) - 'phase' - 'desktopReceivedAt') IS DISTINCT FROM
        (to_jsonb(OLD) - 'phase' - 'desktopReceivedAt') OR NOT (
      NEW.phase = OLD.phase OR (OLD.phase = 'queued' AND NEW.phase IN ('claimed','expired','uncertain'))
      OR (OLD.phase = 'claimed' AND NEW.phase = 'uncertain')
    ) THEN RAISE EXCEPTION 'Invalid device invocation transition'; END IF;
    IF NEW."desktopReceivedAt" IS DISTINCT FROM OLD."desktopReceivedAt" AND NOT (
      OLD.action = 'user_computer_observe' AND OLD.phase = 'claimed' AND NEW.phase = 'claimed'
      AND OLD."desktopReceivedAt" IS NULL AND NEW."desktopReceivedAt" IS NOT NULL AND
      isfinite(NEW."desktopReceivedAt")
    ) THEN RAISE EXCEPTION 'Invalid native observation claim'; END IF;
    IF OLD.phase = 'queued' AND NEW.phase = 'uncertain' THEN
      -- A queued receipt cannot infer uncertainty. It can preserve that outcome only
      -- if its original, independently settled effect already records it.
      PERFORM e.id FROM external_effects e
        JOIN runs r ON r.id = e."runId" AND r."spaceId" = e."spaceId"
        WHERE e.id = OLD."effectId" AND e.status = 'uncertain' AND e.kind = OLD.action
          AND e."spaceId" = OLD."spaceId" AND r.id = OLD."runId" AND r."userId" = OLD."userId"
          AND device_invocation_matches(OLD, e)
        FOR UPDATE OF e FOR SHARE OF r;
      IF NOT FOUND THEN RAISE EXCEPTION 'Queued receipt requires its matching uncertain device effect'; END IF;
    END IF;
  END IF;
  RETURN NEW;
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
        AND (i.action <> 'user_computer_observe' OR EXISTS (
          SELECT 1 FROM desktop_observe_v1_grants g
            JOIN "session" s ON s.id = g."sessionId" AND s."userId" = i."userId"
            JOIN "user" u ON u.id = s."userId"
          WHERE g."deviceId" = d.id AND g.allowed AND g.revision = i."desktopGrantEpoch"
            AND g."sessionId" = d."sessionId" AND g."credentialDigest" = d."tokenHash"
            AND d."revokedAt" IS NULL AND d.platform IN ('win32','darwin') AND u."deactivatedAt" IS NULL
            AND s."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
        ))
  ) THEN RAISE EXCEPTION 'Device invocation requires an atomic effect claim with its original binding'; END IF;
  PERFORM graphile_worker.add_job(
    CASE WHEN NEW.action = 'user_computer_observe' THEN 'device.invocation-expire.v2'
         ELSE 'device.invocation-expire' END, json_build_object('invocationId', NEW.id),
    run_at => NEW.deadline, job_key => 'device.invocation-expire:' || NEW.id);
  RETURN NULL;
END;
$$;
