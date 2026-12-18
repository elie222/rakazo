-- Build the index separately so existing chats can keep writing during the scan.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "messages_thread_cart_idx"
ON "messages" ("threadId", "cartedAt")
WHERE "cartedAt" IS NOT NULL;
