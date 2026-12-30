-- Additive: the previous release never reads or writes this column. Approvals to use
-- this computer count from when access turned on, not from every settings write.
-- Rows that already allow it keep the moment they last changed, which is what those
-- approvals counted from before this column existed.

-- Hold concurrent host-choice writes until the trigger that maintains the column
-- is in place, so none lands between the backfill and the trigger.
LOCK TABLE "deployment_settings" IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE "deployment_settings" ADD COLUMN "computerHostEnabledAt" TIMESTAMP(3);

-- Before the trigger. A later update that does not change the host choice keeps
-- the stored stamp, which would undo this copy.
UPDATE "deployment_settings"
SET "computerHostEnabledAt" = "updatedAt"
WHERE "computerHost" = 'this-mac';

-- Whatever code writes the row: turning host access on starts a consent period,
-- turning it off ends it, and writing the same choice again leaves the period alone.
CREATE OR REPLACE FUNCTION deployment_settings_host_enabled_at() RETURNS trigger
LANGUAGE plpgsql AS $host$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."computerHost" = 'this-mac' THEN
      NEW."computerHostEnabledAt" := CURRENT_TIMESTAMP;
    ELSE
      NEW."computerHostEnabledAt" := NULL;
    END IF;
  ELSIF NEW."computerHost" IS DISTINCT FROM OLD."computerHost" THEN
    IF NEW."computerHost" = 'this-mac' THEN
      NEW."computerHostEnabledAt" := CURRENT_TIMESTAMP;
    ELSE
      NEW."computerHostEnabledAt" := NULL;
    END IF;
  ELSE
    NEW."computerHostEnabledAt" := OLD."computerHostEnabledAt";
  END IF;
  RETURN NEW;
END;
$host$;

DROP TRIGGER IF EXISTS deployment_settings_host_enabled_at ON "deployment_settings";
CREATE TRIGGER deployment_settings_host_enabled_at
  BEFORE INSERT OR UPDATE ON "deployment_settings"
  FOR EACH ROW EXECUTE FUNCTION deployment_settings_host_enabled_at();
