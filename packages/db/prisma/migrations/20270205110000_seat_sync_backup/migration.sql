-- Membership commits even if the API disappears before it can contact billing.
CREATE FUNCTION queue_seat_sync(org_id TEXT) RETURNS void
LANGUAGE plpgsql AS $seat$
BEGIN
  IF to_regnamespace('graphile_worker') IS NULL THEN
    RETURN;
  END IF;
  -- Either checkout sees this membership at its first count or we see its
  -- account and schedule recovery. Concurrent membership changes can overlap.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('seat-account:' || org_id, 0));
  IF EXISTS (
    SELECT 1 FROM billing_accounts
    WHERE "organizationId" = org_id
      AND "creditAmountCents" IS NULL AND "byokPriceCents" IS NULL
  ) THEN
    PERFORM graphile_worker.add_job(
      'billing.sync-seats', json_build_object('organizationId', org_id),
      -- Allow a seat update and a refresh (30 seconds each) plus dispatch margin.
      -- The lease still protects a writer recounting concurrent membership changes.
      run_at => clock_timestamp() + interval '75 seconds',
      job_key => 'billing.sync-seats:' || org_id,
      -- Roster churn must not postpone an outstanding backup or an immediate retry.
      job_key_mode => 'preserve_run_at'
    );
  END IF;
END;
$seat$;

CREATE FUNCTION schedule_seat_sync() RETURNS trigger
LANGUAGE plpgsql AS $seat$
DECLARE
  org_id TEXT;
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- Account deletion cascades across teams. Take the keyed job locks in the
    -- same order even when two accounts joined those teams in opposite orders.
    FOR org_id IN
      SELECT DISTINCT "organizationId" FROM removed_members WHERE role <> 'guest' ORDER BY 1
    LOOP
      PERFORM queue_seat_sync(org_id);
    END LOOP;
  ELSIF (NEW.role <> 'guest') IS DISTINCT FROM COALESCE(OLD.role <> 'guest', false) THEN
    PERFORM queue_seat_sync(NEW."organizationId");
  END IF;
  RETURN NULL;
END;
$seat$;

CREATE TRIGGER member_delete_seat_sync
AFTER DELETE ON member REFERENCING OLD TABLE AS removed_members
FOR EACH STATEMENT EXECUTE FUNCTION schedule_seat_sync();

CREATE TRIGGER member_schedule_seat_sync
AFTER INSERT OR UPDATE OF role ON member
FOR EACH ROW EXECUTE FUNCTION schedule_seat_sync();

CREATE FUNCTION lock_seat_account_creation() RETURNS trigger
LANGUAGE plpgsql AS $seat$
BEGIN
  -- Match the parent-before-seat lock order of cascading organization deletion.
  PERFORM id FROM organization WHERE id = NEW."organizationId" FOR KEY SHARE;
  PERFORM pg_advisory_xact_lock(hashtextextended('seat-account:' || NEW."organizationId", 0));
  RETURN NEW;
END;
$seat$;

CREATE TRIGGER billing_account_first_count
BEFORE INSERT ON billing_accounts
FOR EACH ROW EXECUTE FUNCTION lock_seat_account_creation();
