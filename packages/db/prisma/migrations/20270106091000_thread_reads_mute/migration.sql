-- A member's own mute for a chat. Additive; the previous release never reads it.
-- Null means the member never chose, so a bot's own notification setting still decides.
ALTER TABLE "thread_reads" ADD COLUMN "muted" BOOLEAN;
