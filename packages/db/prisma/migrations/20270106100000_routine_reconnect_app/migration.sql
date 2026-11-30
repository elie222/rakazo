-- Additive: the previous release never reads or writes this column.
ALTER TABLE "routines" ADD COLUMN "reconnectApp" JSONB;

-- Whatever code writes the row, a change to what the routine does or whose accounts it uses, or
-- switching it back on, ends its hold for an app sign-in; its next occurrence runs and shows the
-- card again if still needed.
CREATE OR REPLACE FUNCTION clear_routine_reconnect_app() RETURNS trigger
LANGUAGE plpgsql AS $clear$
BEGIN
  IF NEW."reconnectApp" IS NOT NULL
     AND NEW."reconnectApp" IS NOT DISTINCT FROM OLD."reconnectApp"
     AND (NEW.prompt IS DISTINCT FROM OLD.prompt
       OR NEW.watch IS DISTINCT FROM OLD.watch
       OR NEW."userId" IS DISTINCT FROM OLD."userId"
       OR (NEW.active AND NOT OLD.active)) THEN
    NEW."reconnectApp" := NULL;
  END IF;
  RETURN NEW;
END;
$clear$;
DROP TRIGGER IF EXISTS routines_clear_reconnect_app ON routines;
CREATE TRIGGER routines_clear_reconnect_app BEFORE UPDATE ON routines
FOR EACH ROW EXECUTE FUNCTION clear_routine_reconnect_app();

-- Additive: the previous release never reads or writes this column.
ALTER TABLE "connections" ADD COLUMN "signedInAt" TIMESTAMP(3);

-- Whatever code connects the row (completion, live sync, reconciliation), its first connection is
-- recorded, so an abandoned first sign-in never counts as one that worked.
CREATE OR REPLACE FUNCTION set_connection_signed_in_at() RETURNS trigger
LANGUAGE plpgsql AS $signed$
BEGIN
  IF NEW.status = 'connected' AND NEW."signedInAt" IS NULL THEN
    NEW."signedInAt" := CURRENT_TIMESTAMP;
  END IF;
  RETURN NEW;
END;
$signed$;
DROP TRIGGER IF EXISTS connections_set_signed_in_at ON connections;
CREATE TRIGGER connections_set_signed_in_at BEFORE INSERT OR UPDATE ON connections
FOR EACH ROW EXECUTE FUNCTION set_connection_signed_in_at();

-- After the trigger, so a row the previous release connects meanwhile is stamped too. Only rows
-- that show they once connected: an error row without a ref is a first sign-in that failed.
UPDATE "connections" SET "signedInAt" = "updatedAt"
WHERE "signedInAt" IS NULL
  AND (status = 'connected' OR (status = 'error' AND "providerRef" IS NOT NULL));
