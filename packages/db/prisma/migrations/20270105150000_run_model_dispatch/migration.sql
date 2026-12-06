CREATE TABLE "run_model_dispatches" (
    "runId" TEXT PRIMARY KEY REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

ALTER TABLE "run_model_dispatches" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "run_model_dispatches_read" ON "run_model_dispatches" FOR SELECT
    USING (EXISTS (SELECT 1 FROM "runs" WHERE "runs"."id" = "run_model_dispatches"."runId"));
CREATE POLICY "run_model_dispatches_insert" ON "run_model_dispatches" FOR INSERT
    WITH CHECK (EXISTS (SELECT 1 FROM "runs" WHERE "runs"."id" = "run_model_dispatches"."runId"));
