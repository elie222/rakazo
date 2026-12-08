-- deferred
-- Previous API versions still read a bot's one chat identity by bot alone.
DROP INDEX CONCURRENTLY IF EXISTS "messaging_identities_botId_key";
