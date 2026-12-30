-- A constant default classifies existing rows and inserts from older API versions as computers.
-- Mobile enrollment is not enabled until all old computer selectors have drained.
ALTER TABLE "user_devices"
  ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'computer',
  ADD CONSTRAINT "user_devices_kind" CHECK ("kind" IN ('computer', 'mobile'));

-- A membership change affects the owner on the active-computer side of the update.
-- Keep the existing lock and definer authority used by the approval route and device writes.
CREATE OR REPLACE FUNCTION clear_routine_computer_on_device_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $clear$
DECLARE
  affected_owner text;
BEGIN
  affected_owner := COALESCE(NEW."userId", OLD."userId");
  IF TG_OP = 'UPDATE' AND OLD."kind" = 'computer' AND OLD."revokedAt" IS NULL THEN
    affected_owner := OLD."userId";
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('routine_computer'), hashtext(affected_owner));
  UPDATE routines SET "computerPromptHash" = NULL
  WHERE "userId" = affected_owner AND "computerPromptHash" IS NOT NULL;
  RETURN NULL;
END;
$clear$;

-- Mobile pair/delete continues to leave owner-computer approvals alone.
DROP TRIGGER user_devices_pair_clears_routine_computer ON user_devices;
CREATE TRIGGER user_devices_pair_clears_routine_computer AFTER INSERT ON user_devices
FOR EACH ROW WHEN (NEW."kind" = 'computer')
EXECUTE FUNCTION clear_routine_computer_on_device_change();

CREATE TRIGGER user_devices_delete_clears_routine_computer AFTER DELETE ON user_devices
FOR EACH ROW WHEN (OLD."kind" = 'computer')
EXECUTE FUNCTION clear_routine_computer_on_device_change();

DROP TRIGGER user_devices_revoke_clears_routine_computer ON user_devices;
CREATE TRIGGER user_devices_revoke_clears_routine_computer AFTER UPDATE OF "revokedAt", "kind" ON user_devices
FOR EACH ROW WHEN (
  (OLD."kind" = 'computer' AND OLD."revokedAt" IS NULL) IS DISTINCT FROM
  (NEW."kind" = 'computer' AND NEW."revokedAt" IS NULL)
)
EXECUTE FUNCTION clear_routine_computer_on_device_change();
