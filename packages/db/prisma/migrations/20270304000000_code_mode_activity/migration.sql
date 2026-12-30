ALTER TABLE "tasks" ADD COLUMN "codeModeActivity" TEXT;
CREATE INDEX "tasks_code_mode_expiry" ON "tasks" ("createdAt") WHERE "codeModeActivity" IS NOT NULL;
