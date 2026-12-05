CREATE INDEX CONCURRENTLY "messages_mcp_approval_thread_idx" ON "messages" ("threadId", "createdAt" DESC)
WHERE blocks @> '[{"kind":"mcp_approval"}]'::jsonb;
