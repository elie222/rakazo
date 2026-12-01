-- Only a future authorized intake can create an invocation: stage its record while
-- the exact effect is approved, then claim that effect in the same transaction.
-- This migration neither claims an approval nor delivers a device command.
CREATE TABLE device_invocations (
  id TEXT PRIMARY KEY CHECK (length(btrim(id)) > 0),
  "effectId" TEXT NOT NULL UNIQUE REFERENCES external_effects(id) ON DELETE CASCADE ON UPDATE CASCADE,
  -- Keep the original target binding even if the device is subsequently removed.
  "deviceId" TEXT NOT NULL CHECK (length(btrim("deviceId")) > 0),
  "userId" TEXT NOT NULL,
  "spaceId" TEXT NOT NULL,
  "runId" TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action = 'android.app_usage.today'),
  "actionVersion" INTEGER NOT NULL CHECK ("actionVersion" = 1),
  "packageName" TEXT NOT NULL CHECK (length("packageName") <= 255 AND
    "packageName" ~ '^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$'),
  deadline TIMESTAMPTZ(3) NOT NULL CHECK (isfinite(deadline)),
  phase TEXT NOT NULL DEFAULT 'queued' CHECK (phase IN ('queued','claimed','expired','uncertain'))
);

ALTER TABLE device_invocations ENABLE ROW LEVEL SECURITY;
CREATE POLICY device_invocations_tenant ON device_invocations USING (
  "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND
  "userId" = NULLIF(current_setting('app.user_id', true), '')
);
CREATE POLICY device_invocations_system ON device_invocations USING ((SELECT app_rls_bypass()));

CREATE FUNCTION guard_device_invocation() RETURNS trigger LANGUAGE plpgsql AS $$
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
    IF (to_jsonb(NEW) - 'phase') IS DISTINCT FROM (to_jsonb(OLD) - 'phase') OR NOT (
      NEW.phase = OLD.phase OR (OLD.phase = 'queued' AND NEW.phase IN ('claimed','expired','uncertain'))
      OR (OLD.phase = 'claimed' AND NEW.phase = 'uncertain')
    ) THEN RAISE EXCEPTION 'Invalid device invocation transition'; END IF;
    IF OLD.phase = 'queued' AND NEW.phase = 'uncertain' THEN
      -- A queued receipt cannot infer uncertainty. It can preserve that outcome only
      -- if its original, independently settled effect already records it.
      PERFORM e.id FROM external_effects e
        JOIN runs r ON r.id = e."runId" AND r."spaceId" = e."spaceId"
        WHERE e.id = OLD."effectId" AND e.status = 'uncertain' AND e.kind = OLD.action
          AND e."spaceId" = OLD."spaceId" AND r.id = OLD."runId" AND r."userId" = OLD."userId"
          AND e.request = jsonb_build_object(
            'deviceId', OLD."deviceId", 'action', OLD.action, 'version', OLD."actionVersion",
            'input', jsonb_build_object('packageName', OLD."packageName"))
        FOR UPDATE OF e FOR SHARE OF r;
      IF NOT FOUND THEN RAISE EXCEPTION 'Queued receipt requires its matching uncertain device effect'; END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER guard_device_invocation BEFORE INSERT OR UPDATE ON device_invocations
  FOR EACH ROW EXECUTE FUNCTION guard_device_invocation();

CREATE FUNCTION arm_device_invocation_expiry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- At transaction end the independent approval owner must have claimed the exact effect.
  -- A missing queue or failed add_job must roll the effect and invocation back together.
  IF NOT EXISTS (
    SELECT 1 FROM device_invocations i
      JOIN external_effects e ON e.id = i."effectId" AND e."runId" = i."runId" AND e."spaceId" = i."spaceId"
      JOIN runs r ON r.id = i."runId" AND r."userId" = i."userId" AND r."spaceId" = i."spaceId"
      JOIN user_devices d ON d.id = i."deviceId" AND d."userId" = i."userId"
      WHERE i.id = NEW.id AND i.phase = 'queued' AND e.status = 'executing' AND e.kind = i.action
        AND e.request = jsonb_build_object(
          'deviceId', i."deviceId", 'action', i.action, 'version', i."actionVersion",
          'input', jsonb_build_object('packageName', i."packageName"))
  ) THEN RAISE EXCEPTION 'Device invocation requires an atomic effect claim with its original binding'; END IF;
  PERFORM graphile_worker.add_job(
    'device.invocation-expire', json_build_object('invocationId', NEW.id),
    run_at => NEW.deadline, job_key => 'device.invocation-expire:' || NEW.id);
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER arm_device_invocation_expiry AFTER INSERT ON device_invocations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION arm_device_invocation_expiry();
