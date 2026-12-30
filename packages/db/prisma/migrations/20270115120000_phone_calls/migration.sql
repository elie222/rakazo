CREATE TABLE "phone_lines" (
    "id" TEXT PRIMARY KEY,
    "spaceId" TEXT NOT NULL REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "provider" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX "phone_lines_provider_externalId_key" ON "phone_lines"("provider", "externalId");
CREATE UNIQUE INDEX "phone_lines_userId_provider_key" ON "phone_lines"("userId", "provider");
CREATE INDEX "phone_lines_spaceId_idx" ON "phone_lines"("spaceId");

ALTER TABLE "phone_lines" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "phone_lines_tenant" ON "phone_lines"
    USING ("spaceId" = current_setting('app.space_id', true) AND "userId" = current_setting('app.user_id', true));
CREATE POLICY "phone_lines_system" ON "phone_lines"
    USING ((SELECT app_rls_bypass()));

CREATE TABLE "phone_calls" (
    "id" TEXT PRIMARY KEY,
    "spaceId" TEXT NOT NULL REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "botId" TEXT NOT NULL REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "threadId" TEXT NOT NULL REFERENCES "threads"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "runId" TEXT NOT NULL,
    "lineId" TEXT REFERENCES "phone_lines"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    "provider" TEXT NOT NULL,
    "externalId" TEXT,
    "toNumber" TEXT NOT NULL,
    "toLabel" TEXT NOT NULL,
    "goal" TEXT NOT NULL,
    "facts" JSONB NOT NULL DEFAULT '[]',
    "language" TEXT,
    "status" TEXT NOT NULL,
    "endReason" TEXT,
    "outcome" TEXT,
    "transcript" JSONB NOT NULL DEFAULT '[]',
    "streamTokenHash" TEXT NOT NULL,
    "maxSeconds" INTEGER NOT NULL,
    "connectedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX "phone_calls_provider_externalId_key" ON "phone_calls"("provider", "externalId");
CREATE INDEX "phone_calls_userId_createdAt_idx" ON "phone_calls"("userId", "createdAt");
CREATE INDEX "phone_calls_threadId_idx" ON "phone_calls"("threadId");
CREATE INDEX "phone_calls_status_idx" ON "phone_calls"("status");

ALTER TABLE "phone_calls" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "phone_calls_tenant" ON "phone_calls"
    USING ("spaceId" = current_setting('app.space_id', true) AND "userId" = current_setting('app.user_id', true));
CREATE POLICY "phone_calls_system" ON "phone_calls"
    USING ((SELECT app_rls_bypass()));
