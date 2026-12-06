CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "messaging_identities_botId_userId_key" ON "messaging_identities" ("botId", "userId");
