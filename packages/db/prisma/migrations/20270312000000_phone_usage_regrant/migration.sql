-- Previous servers only delete and reinsert the grant. Defer until commit so
-- current servers can settle work, cancel its backup and arrange notifications first.
-- A real insert is the boundary: a repeated enable skips it, and another
-- transaction cannot admit work under the new grant until it is visible.
CREATE FUNCTION settle_regranted_phone_usage() RETURNS trigger
LANGUAGE plpgsql AS $body$
DECLARE
  work RECORD;
  locked_at TIMESTAMP;
BEGIN
  FOR work IN
    SELECT id, "effectId", "runId", "spaceId", phase, deadline
    FROM device_invocations
    WHERE "deviceId" = NEW."deviceId" AND action = NEW.action AND "actionVersion" = 1
      AND phase IN ('queued', 'claimed') AND deadline > (clock_timestamp() AT TIME ZONE 'UTC')
    ORDER BY deadline, id FOR UPDATE
  LOOP
    -- As in claim and submit, check after the lock. Leave ordinary timeouts
    -- (including late inserts rejected by check_device_invocation_grant) alone.
    locked_at := clock_timestamp() AT TIME ZONE 'UTC';
    IF work.deadline <= locked_at THEN CONTINUE; END IF;

    UPDATE device_invocations
    SET phase = CASE WHEN work.phase = 'claimed' THEN 'uncertain' ELSE 'expired' END,
        "updatedAt" = locked_at
    WHERE id = work.id;

    UPDATE external_effects
    SET status = 'completed', "updatedAt" = locked_at,
        result = '{"error":"Phone usage access changed before this request finished."}'::jsonb
    WHERE id = work."effectId" AND "spaceId" = work."spaceId" AND "runId" = work."runId"
      AND kind = 'phone_app_usage' AND status = 'executing';
  END LOOP;
  RETURN NULL;
END;
$body$;

CREATE CONSTRAINT TRIGGER settle_regranted_phone_usage
  AFTER INSERT ON device_grants DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.action = 'app_usage.today')
  EXECUTE FUNCTION settle_regranted_phone_usage();
