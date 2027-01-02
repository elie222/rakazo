-- Each person's approval rules for this bot alone.
ALTER TABLE "bots" ADD COLUMN "approvalRules" JSONB NOT NULL DEFAULT '[]';
