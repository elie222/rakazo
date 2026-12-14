-- The earlier trigger keeps this function. Stamp the approval period when the
-- row is written. CURRENT_TIMESTAMP is the start of the waiting transaction, so
-- a writer blocked on the row lock would begin the new period before approvals
-- recorded during the wait, and those would count as already inside it.
CREATE OR REPLACE FUNCTION deployment_settings_host_enabled_at() RETURNS trigger
LANGUAGE plpgsql AS $host$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."computerHost" = 'this-mac' THEN
      NEW."computerHostEnabledAt" := clock_timestamp();
    ELSE
      NEW."computerHostEnabledAt" := NULL;
    END IF;
  ELSIF NEW."computerHost" IS DISTINCT FROM OLD."computerHost" THEN
    IF NEW."computerHost" = 'this-mac' THEN
      NEW."computerHostEnabledAt" := clock_timestamp();
    ELSE
      NEW."computerHostEnabledAt" := NULL;
    END IF;
  ELSE
    NEW."computerHostEnabledAt" := OLD."computerHostEnabledAt";
  END IF;
  RETURN NEW;
END;
$host$;
