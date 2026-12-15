SET lock_timeout = '5s';

ALTER TABLE "meeting_sessions" ADD COLUMN IF NOT EXISTS "safety" JSONB;
