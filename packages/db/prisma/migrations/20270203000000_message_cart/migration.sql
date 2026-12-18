-- The pending index build leaves the deploy's connection-wide lock timeout unset.
SET LOCAL lock_timeout = '5s';
ALTER TABLE "messages" ADD COLUMN "cartEntries" JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "cartedAt" TIMESTAMP(3);
