-- The previous release reads the flag the same way and still writes it on a pause.

-- 20270111000000 guessed from run history which paused routines had been turned back on, and a
-- test run of a routine still paused looks like one. A routine no code has written since that
-- migration started is in the state it was then: off with failurePausedAt set is what was read as
-- paused by failures before it. One written since, such as one turned on, keeps its flag.
UPDATE "routines" SET "failurePaused" = true
WHERE NOT "active" AND "failurePausedAt" IS NOT NULL AND NOT "failurePaused"
  AND ("updatedAt" AT TIME ZONE 'UTC') < (
    SELECT "started_at" FROM "_prisma_migrations"
    WHERE "migration_name" = '20270111000000_routine_failure_paused' AND "finished_at" IS NOT NULL
      AND "rolled_back_at" IS NULL
    ORDER BY "started_at" DESC LIMIT 1
  );

-- Whatever code writes the row, a pause that writes failurePausedAt marks it, including one by an
-- instance of a release from before the flag, and turning the routine back on clears the mark.
DROP TRIGGER IF EXISTS routines_clear_failure_paused ON routines;
DROP FUNCTION IF EXISTS clear_routine_failure_paused();
CREATE OR REPLACE FUNCTION set_routine_failure_paused() RETURNS trigger
LANGUAGE plpgsql AS $set$
BEGIN
  IF NEW.active AND NOT OLD.active THEN
    NEW."failurePaused" := false;
  ELSIF NOT NEW.active AND NEW."failurePausedAt" IS NOT NULL
     AND NEW."failurePausedAt" IS DISTINCT FROM OLD."failurePausedAt" THEN
    NEW."failurePaused" := true;
  END IF;
  RETURN NEW;
END;
$set$;
DROP TRIGGER IF EXISTS routines_set_failure_paused ON routines;
CREATE TRIGGER routines_set_failure_paused BEFORE UPDATE OF active, "failurePausedAt" ON routines
FOR EACH ROW EXECUTE FUNCTION set_routine_failure_paused();
