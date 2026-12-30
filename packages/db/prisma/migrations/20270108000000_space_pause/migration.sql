ALTER TABLE "spaces" ADD COLUMN "pausedAt" TIMESTAMP(3);

-- Every path that starts agent work inserts a run, so a paused Space refuses them here.
CREATE FUNCTION refuse_runs_in_paused_space() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "spaces" WHERE "id" = NEW."spaceId" AND "pausedAt" IS NOT NULL) THEN
    RAISE EXCEPTION 'This space is paused' USING ERRCODE = 'RKZ01';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER refuse_runs_in_paused_space BEFORE INSERT ON "runs"
FOR EACH ROW EXECUTE FUNCTION refuse_runs_in_paused_space();
