-- Additive: the previous release never reads or writes this column.
ALTER TABLE "routines" ADD COLUMN "failurePaused" BOOLEAN NOT NULL DEFAULT false;

-- Routines failing runs paused that have not run since, so were not turned back on.
UPDATE "routines" SET "failurePaused" = true
WHERE NOT "active" AND "failurePausedAt" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "runs"
    WHERE "runs"."routineId" = "routines"."id" AND "runs"."trigger" = 'routine'
      AND "runs"."status" IN ('completed', 'failed')
      AND "runs"."createdAt" > "routines"."failurePausedAt"
  );

-- Whatever code turns a routine back on, it is no longer off because its runs failed.
CREATE OR REPLACE FUNCTION clear_routine_failure_paused() RETURNS trigger
LANGUAGE plpgsql AS $clear$
BEGIN
  NEW."failurePaused" := false;
  RETURN NEW;
END;
$clear$;
DROP TRIGGER IF EXISTS routines_clear_failure_paused ON routines;
CREATE TRIGGER routines_clear_failure_paused BEFORE UPDATE OF active ON routines
FOR EACH ROW WHEN (NEW.active AND NOT OLD.active AND NEW."failurePaused")
EXECUTE FUNCTION clear_routine_failure_paused();
