-- Row-level security for run attempts, through the run each one belongs to. Every query reaches
-- them beside that run, in its Space's tenant context or as system. One statement, so a lost lock
-- can be retried.
DO $$
BEGIN
  ALTER TABLE "attempts" ENABLE ROW LEVEL SECURITY;
  CREATE POLICY "attempts_tenant" ON "attempts" USING (
    EXISTS (
      SELECT 1 FROM "runs" r
      WHERE r.id = "attempts"."runId"
        AND r."spaceId" = NULLIF(current_setting('app.space_id', true), '')
    )
  );
  CREATE POLICY "attempts_system" ON "attempts" USING ((SELECT app_rls_bypass()));
END $$;
