-- Existing routines have never sent outside the app.
ALTER TABLE routines ADD COLUMN "sendToMessagingApp" boolean NOT NULL DEFAULT false;
ALTER TABLE routines ALTER COLUMN "sendToMessagingApp" SET DEFAULT true;

-- One-shot routines disappear before the process that ran them sends the reply.
ALTER TABLE runs ADD COLUMN "routineReplyMessageId" text, ADD COLUMN "routineReplyIdentityId" text;
CREATE TRIGGER runs_schedule_routine_reply AFTER UPDATE OF "routineReplyMessageId" ON runs
FOR EACH ROW WHEN (NEW."routineReplyMessageId" IS NOT NULL AND OLD."routineReplyMessageId" IS NULL)
EXECUTE FUNCTION schedule_run_reply_delivery();
