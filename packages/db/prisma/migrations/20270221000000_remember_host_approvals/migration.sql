-- Switching to Docker pauses local access. Clearing the host choice forgets approvals.
CREATE OR REPLACE FUNCTION deployment_settings_host_enabled_at() RETURNS trigger
LANGUAGE plpgsql AS $host$
BEGIN
  IF NEW."computerHost" = 'this-mac' THEN
    NEW."computerHostEnabledAt" := COALESCE(OLD."computerHostEnabledAt", clock_timestamp());
  ELSIF NEW."computerHost" = 'docker' THEN
    NEW."computerHostEnabledAt" := OLD."computerHostEnabledAt";
  ELSE
    NEW."computerHostEnabledAt" := NULL;
  END IF;
  RETURN NEW;
END;
$host$;
