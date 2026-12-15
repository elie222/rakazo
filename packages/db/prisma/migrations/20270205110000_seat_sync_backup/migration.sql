-- Membership commits even if the API disappears before it can contact billing.
CREATE FUNCTION schedule_seat_sync() RETURNS trigger
LANGUAGE plpgsql AS $seat$
DECLARE
  org_id TEXT := COALESCE(NEW."organizationId", OLD."organizationId");
BEGIN
  IF COALESCE(NEW.role <> 'guest', false) = COALESCE(OLD.role <> 'guest', false)
    OR to_regnamespace('graphile_worker') IS NULL THEN
    RETURN NULL;
  END IF;
  -- A checkout can activate and count seats before this membership commits.
  IF EXISTS (
    SELECT 1 FROM billing_accounts
    WHERE "organizationId" = org_id
      AND "creditAmountCents" IS NULL AND "byokPriceCents" IS NULL
  ) THEN
    PERFORM graphile_worker.add_job(
      'billing.sync-seats', json_build_object('organizationId', org_id),
      -- One billing request (30 seconds) plus dispatch margin. The seat lease
      -- serializes recovery with a live attempt that needs multiple requests.
      run_at => clock_timestamp() + interval '45 seconds',
      job_key => 'billing.sync-seats:' || org_id
    );
  END IF;
  RETURN NULL;
END;
$seat$;

CREATE TRIGGER member_schedule_seat_sync
AFTER INSERT OR UPDATE OF role OR DELETE ON member
FOR EACH ROW EXECUTE FUNCTION schedule_seat_sync();
