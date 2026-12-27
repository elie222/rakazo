-- deferred
BEGIN;
DROP TRIGGER routine_compat_input ON routines;
DROP TRIGGER routine_compat_output ON routines;
DROP FUNCTION routine_previous_write();
DROP FUNCTION routine_project_subscriptions();
DROP FUNCTION routine_legacy_subscriptions(routines);
-- spaceEvents was retired in 20270207180000. Never turn paused bot events into live subscriptions.
ALTER TABLE routines DROP COLUMN "webhookEnabled", DROP COLUMN "githubEnabled",
  DROP COLUMN "messageProvider", DROP COLUMN "emailSenders", DROP COLUMN "eventFilters",
  DROP COLUMN "spaceEvents";
COMMIT;
