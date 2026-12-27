-- deferred
-- Routine item tracking was retired; routines use scratchpad or workspace files for durable state.
DROP TRIGGER IF EXISTS routines_clear_items_on_transfer ON "routines";
DROP FUNCTION IF EXISTS clear_routine_items_on_transfer();
DROP TABLE IF EXISTS "routine_items";
DROP TYPE IF EXISTS "RoutineItemDecision";
ALTER TABLE "routines" DROP COLUMN IF EXISTS "rememberItems";
