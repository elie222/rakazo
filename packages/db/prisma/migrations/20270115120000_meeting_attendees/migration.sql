-- Additive: the previous release never reads this column, and rows it writes leave it empty.
ALTER TABLE "meeting_sessions" ADD COLUMN IF NOT EXISTS "attendees" TEXT;
