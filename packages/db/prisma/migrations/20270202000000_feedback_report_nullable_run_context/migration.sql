-- Additive: drops NOT NULL so feedback sent from app settings needs no bot, thread, or run.
-- The previous release only inserts non-null values from the bot tool and never reads this table.
ALTER TABLE "feedback_reports"
  ALTER COLUMN "botId" DROP NOT NULL,
  ALTER COLUMN "threadId" DROP NOT NULL,
  ALTER COLUMN "runId" DROP NOT NULL;
