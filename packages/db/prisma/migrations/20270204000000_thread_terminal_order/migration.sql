-- Keep the latest terminal lookup bounded even when a thread has years of runs.
CREATE INDEX CONCURRENTLY "runs_thread_terminal_idx"
ON "runs" ("threadId", COALESCE("completedAt", "createdAt") DESC, "createdAt" DESC, id DESC)
WHERE status IN ('failed', 'completed', 'cancelled') AND trigger NOT IN ('bot_message', 'tickets');
