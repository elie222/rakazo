-- Sole statement so CREATE INDEX CONCURRENTLY runs outside an implicit transaction.
CREATE UNIQUE INDEX CONCURRENTLY "threads_memberBotId_memberUserId_key" ON "threads"("memberBotId", "memberUserId");
