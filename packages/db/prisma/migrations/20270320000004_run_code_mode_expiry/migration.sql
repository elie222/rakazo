CREATE INDEX CONCURRENTLY IF NOT EXISTS "runs_code_mode_expiry" ON runs ("createdAt") WHERE "codeModeActivity" IS NOT NULL;
