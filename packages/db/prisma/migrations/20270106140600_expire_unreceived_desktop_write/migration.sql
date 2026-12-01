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
          AND e.id = OLD."effectId" AND e.status = 'completed' AND e.kind = OLD.action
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
