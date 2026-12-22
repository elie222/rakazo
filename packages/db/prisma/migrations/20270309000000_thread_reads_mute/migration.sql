-- A member's own mute for a chat. Additive; the previous release never reads it.
-- Null means the member never chose, so a bot's own notification setting still decides.
-- A busy table waits briefly rather than queueing live chat reads behind the ALTER.
SET LOCAL lock_timeout = '5s';
ALTER TABLE "thread_reads" ADD COLUMN "muted" BOOLEAN;
