-- Standing computer approvals in previous Workers read public tool names from kind.
-- Store grant-bound effects in their own namespace; receipts keep the public action.
DO $migration$
DECLARE pending record;
BEGIN
SET LOCAL row_security = off;

CREATE FUNCTION desktop_invocation_effect_kind(action_name text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE action_name
    WHEN 'user_computer_observe' THEN 'desktop.observe.v1'
    WHEN 'user_computer_act' THEN 'desktop.act.v1'
    WHEN 'user_computer_shell' THEN 'desktop.shell.v1'
    ELSE action_name
  END;
$$;

-- This table lock covers the complete rewrite. No concurrent writer can use the
-- temporary trigger state. Only kind changes, including on pending cards/receipts.
ALTER TABLE external_effects
  DROP CONSTRAINT desktop_action_effect_kind, DROP CONSTRAINT desktop_observe_effect_kind,
  DISABLE TRIGGER guard_desktop_action_effect, DISABLE TRIGGER guard_desktop_observe_effect;
UPDATE external_effects SET kind = desktop_invocation_effect_kind(kind)
  WHERE kind IN ('user_computer_observe','user_computer_act','user_computer_shell')
    AND ("desktopObserveGrantRevision" IS NOT NULL OR "desktopActionGrantRevision" IS NOT NULL);
ALTER TABLE external_effects
  ENABLE TRIGGER guard_desktop_action_effect, ENABLE TRIGGER guard_desktop_observe_effect,
  ADD CONSTRAINT desktop_observe_effect_kind CHECK (
    ("desktopObserveGrantRevision" IS NOT NULL) = (kind = 'desktop.observe.v1')
  ) NOT VALID,
  ADD CONSTRAINT desktop_action_effect_kind CHECK (
    ("desktopActionGrantRevision" IS NOT NULL) = (kind IN ('desktop.act.v1','desktop.shell.v1'))
  ) NOT VALID;

CREATE OR REPLACE FUNCTION guard_desktop_action_effect() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."desktopApprovalMessageId" IS NOT NULL OR (NEW."desktopActionGrantRevision" IS NOT NULL AND NEW.status <> 'intended')
    THEN RAISE EXCEPTION 'Desktop act requires its original approval card'; END IF;
    RETURN NEW;
  END IF;
  -- An older API cannot consume the pending card without recording who answered it.
  IF OLD."desktopActionGrantRevision" IS NOT NULL AND OLD.status = 'intended' AND NEW.status = 'approved'
    AND NEW."desktopApprovalMessageId" IS NULL THEN RAISE EXCEPTION 'Desktop action requires its original approval card'; END IF;
  -- A previous worker can see an approved row. It must not claim it through its
  -- ordinary execution path: the new owner stages the matching receipt before claiming.
  IF (OLD."desktopObserveGrantRevision" IS NOT NULL OR OLD."desktopActionGrantRevision" IS NOT NULL)
    AND NEW.status = 'executing' AND OLD.status <> 'executing' AND NOT EXISTS (
    SELECT 1 FROM device_invocations i JOIN runs r ON r.id = OLD."runId"
    WHERE i."effectId" = OLD.id AND desktop_invocation_effect_kind(i.action) = OLD.kind AND i.phase = 'queued'
      AND i."runId" = r.id AND i."spaceId" = r."spaceId" AND i."userId" = r."userId"
      AND i."actionVersion" = 1 AND device_invocation_matches(i,OLD)
      AND (OLD."desktopActionGrantRevision" IS NULL OR desktop_owner_approved_action(r,OLD))
  ) THEN RAISE EXCEPTION 'Desktop action requires its approved invocation'; END IF;
  IF NEW."desktopApprovalMessageId" IS DISTINCT FROM OLD."desktopApprovalMessageId" THEN
    IF OLD."desktopApprovalMessageId" IS NOT NULL OR OLD."desktopActionGrantRevision" IS NULL OR
       OLD.status <> 'intended' OR NEW.status <> 'approved' OR NOT EXISTS (
         SELECT 1 FROM runs r WHERE r.id = NEW."runId" AND desktop_owner_approved_action(r,NEW)
       )
    THEN RAISE EXCEPTION 'Invalid desktop action approval card'; END IF;
  END IF;
  IF NEW."desktopActionGrantRevision" IS DISTINCT FROM OLD."desktopActionGrantRevision"
    OR (OLD."desktopActionGrantRevision" IS NOT NULL AND
      (NEW.request IS DISTINCT FROM OLD.request OR NEW.kind IS DISTINCT FROM OLD.kind))
  THEN RAISE EXCEPTION 'Cannot change the original desktop action binding'; END IF;
  RETURN NEW;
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
      OR (OLD.phase = 'claimed' AND NEW.phase IN ('expired','uncertain'))
    ) THEN RAISE EXCEPTION 'Invalid device invocation transition'; END IF;
    IF NEW."desktopReceivedAt" IS DISTINCT FROM OLD."desktopReceivedAt" AND NOT (
      OLD."desktopGrantEpoch" IS NOT NULL AND OLD.phase = 'claimed' AND NEW.phase = 'claimed'
      AND OLD."desktopReceivedAt" IS NULL AND NEW."desktopReceivedAt" IS NOT NULL AND
      isfinite(NEW."desktopReceivedAt")
    ) THEN RAISE EXCEPTION 'Invalid native desktop claim'; END IF;
    IF OLD.phase = 'claimed' AND NEW.phase = 'expired' THEN
      -- A bound write cannot start after its native receipt window closes. The caller
      -- settles the same effect first, while holding these invocation and effect locks.
      PERFORM e.id FROM external_effects e
        JOIN runs r ON r.id = e."runId" AND r."spaceId" = e."spaceId"
        WHERE OLD.action IN ('user_computer_act','user_computer_shell') AND OLD."actionVersion" = 1
          AND OLD."desktopRequestDigest" IS NOT NULL AND OLD."desktopReceivedAt" IS NULL
          AND OLD.deadline <= clock_timestamp()
          AND e.id = OLD."effectId" AND e.status = 'completed' AND e.kind = desktop_invocation_effect_kind(OLD.action)
          AND e.result = '{"outcome":"not_started"}'::jsonb
          AND e."spaceId" = OLD."spaceId" AND r.id = OLD."runId" AND r."userId" = OLD."userId"
          AND device_invocation_matches(OLD, e)
        FOR UPDATE OF e FOR SHARE OF r;
      IF NOT FOUND THEN RAISE EXCEPTION 'Invalid device invocation transition'; END IF;
    END IF;
    IF OLD.phase = 'queued' AND NEW.phase = 'uncertain' THEN
      -- A queued receipt cannot infer uncertainty. It can preserve that outcome only
      -- if its original, independently settled effect already records it.
      PERFORM e.id FROM external_effects e
        JOIN runs r ON r.id = e."runId" AND r."spaceId" = e."spaceId"
        WHERE e.id = OLD."effectId" AND e.status = 'uncertain' AND e.kind = desktop_invocation_effect_kind(OLD.action)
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
      WHERE i.id = NEW.id AND i.phase = 'queued' AND e.status = 'executing' AND e.kind = desktop_invocation_effect_kind(i.action)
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
    CASE WHEN NEW."desktopGrantEpoch" IS NULL THEN 'device.invocation-expire' ELSE 'device.invocation-expire.v5' END,
    json_build_object('invocationId', NEW.id), run_at => NEW.deadline,
    job_key => CASE WHEN NEW."desktopGrantEpoch" IS NULL THEN 'device.invocation-expire:' ELSE 'desktop.invocation-expire.v5:' END || NEW.id);
  RETURN NULL;
END;
$$;

-- A preview Worker can already hold the old expiry job and finish it without
-- recognizing the renamed effect. Arm a separately keyed job for the new reader.
-- On an empty installation the job queue schema may still await provisioning.
FOR pending IN
  SELECT i.id, i.deadline FROM device_invocations i JOIN external_effects e ON e.id = i."effectId"
    WHERE i."desktopGrantEpoch" IS NOT NULL AND i.phase IN ('queued','claimed')
      AND e.status IN ('executing','uncertain')
LOOP
  PERFORM graphile_worker.add_job('device.invocation-expire.v5', json_build_object('invocationId', pending.id),
    run_at => pending.deadline, job_key => 'desktop.invocation-expire.v5:' || pending.id);
END LOOP;
END;
$migration$;
