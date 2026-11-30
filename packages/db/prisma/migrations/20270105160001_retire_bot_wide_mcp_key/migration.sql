-- deferred
-- Previous API versions still upsert by bot and server alone.
DROP INDEX CONCURRENTLY IF EXISTS "bot_mcp_servers_botId_serverId_key";
