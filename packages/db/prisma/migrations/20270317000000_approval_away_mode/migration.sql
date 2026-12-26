-- Add optional approval mode for non-direct ("when you're away") runs: routines, webhooks,
-- tickets, bot messages, and other people in shared channels. Nullable so previous releases run
-- safely alongside during deploys.
ALTER TABLE "action_auto_review_preferences" ADD COLUMN "awayMode" TEXT;
ALTER TABLE "user_action_auto_review_preferences" ADD COLUMN "awayMode" TEXT;
