-- Existing grants remain valid. A re-grant can start before the old grant's
-- deletion commits, so mark the actual insert after any unique-key wait.
ALTER TABLE device_grants ADD COLUMN "activatedAt" TIMESTAMPTZ(6);

CREATE FUNCTION mark_device_grant_activation() RETURNS trigger
LANGUAGE plpgsql AS $body$
BEGIN
  UPDATE device_grants SET "activatedAt" = clock_timestamp()
    WHERE "deviceId" = NEW."deviceId" AND action = NEW.action;
  RETURN NULL;
END;
$body$;

CREATE TRIGGER mark_device_grant_activation
  AFTER INSERT ON device_grants
  FOR EACH ROW WHEN (NEW.action = 'app_usage.today')
  EXECUTE FUNCTION mark_device_grant_activation();

-- The previous worker reads the grant without a lock in the same transaction
-- as the insert. Require that transaction to start after the current activation.
CREATE FUNCTION check_device_invocation_grant() RETURNS trigger
LANGUAGE plpgsql AS $body$
BEGIN
  PERFORM 1 FROM device_grants
    WHERE "deviceId" = NEW."deviceId" AND action = NEW.action
      AND ("activatedAt" IS NULL OR "activatedAt" < transaction_timestamp())
    FOR SHARE;
  IF NOT FOUND THEN
    -- Let even the previous worker finish via its normal unclaimed-expiry path.
    -- Only this never-admitted insert is due immediately. Existing rows keep their deadlines.
    NEW.deadline := LEAST(NEW.deadline, date_trunc('milliseconds', transaction_timestamp() AT TIME ZONE 'UTC'));
  END IF;
  RETURN NEW;
END;
$body$;

CREATE TRIGGER check_device_invocation_grant
  BEFORE INSERT ON device_invocations
  FOR EACH ROW WHEN (NEW.phase = 'queued' AND NEW.action = 'app_usage.today')
  EXECUTE FUNCTION check_device_invocation_grant();
