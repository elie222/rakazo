-- Sole statement so the index builds without blocking routine writes.
CREATE UNIQUE INDEX CONCURRENTLY "routines_botId_pageActionId_key" ON "routines" ("botId", "pageActionId");
