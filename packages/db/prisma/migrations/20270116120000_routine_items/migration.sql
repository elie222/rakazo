ALTER TABLE "routines" ADD COLUMN "rememberItems" BOOLEAN NOT NULL DEFAULT false;

CREATE TYPE "RoutineItemDecision" AS ENUM ('reported', 'skipped');

CREATE TABLE "routine_items" (
    "id" TEXT NOT NULL,
    "routineId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "itemKey" TEXT NOT NULL,
    "decision" "RoutineItemDecision" NOT NULL,
    "decidedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "routine_items_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "routine_items_routineId_fkey" FOREIGN KEY ("routineId")
        REFERENCES "routines"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "routine_items_routineId_decidedAt_id_idx" ON "routine_items"("routineId", "decidedAt" DESC, "id");
CREATE INDEX "routine_items_decidedAt_id_idx" ON "routine_items"("decidedAt", "id");

ALTER TABLE "routine_items" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "routine_items_tenant" ON "routine_items"
    USING ("spaceId" = current_setting('app.space_id', true) AND "userId" = current_setting('app.user_id', true));
CREATE POLICY "routine_items_system" ON "routine_items"
    USING ((SELECT app_rls_bypass()));

CREATE FUNCTION clear_routine_items_on_transfer() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM "routine_items" WHERE "routineId" = OLD.id AND "spaceId" = OLD."spaceId";
    NEW."rememberItems" := false;
    RETURN NEW;
END;
$$;

CREATE TRIGGER routines_clear_items_on_transfer BEFORE UPDATE OF "userId" ON "routines"
FOR EACH ROW WHEN (OLD."userId" IS DISTINCT FROM NEW."userId")
EXECUTE FUNCTION clear_routine_items_on_transfer();
