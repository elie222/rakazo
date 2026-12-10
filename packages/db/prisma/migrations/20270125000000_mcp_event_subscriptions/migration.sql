CREATE TABLE "mcp_event_subscriptions" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "routineId" TEXT,
    "serverId" TEXT NOT NULL,
    "serverRevision" INTEGER NOT NULL,
    "eventName" TEXT NOT NULL,
    "eventArguments" JSONB NOT NULL,
    "secretId" TEXT NOT NULL,
    "remoteId" TEXT,
    "refreshBefore" TIMESTAMP(3),
    "retryAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "mcp_event_subscriptions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "mcp_event_subscriptions_spaceId_fkey" FOREIGN KEY ("spaceId")
        REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "mcp_event_subscriptions_routineId_fkey" FOREIGN KEY ("routineId")
        REFERENCES "routines"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "mcp_event_subscriptions_secretId_fkey" FOREIGN KEY ("secretId")
        REFERENCES "secrets"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "mcp_event_subscriptions_secretId_key" ON "mcp_event_subscriptions"("secretId");
CREATE UNIQUE INDEX "mcp_event_subscriptions_routineId_key" ON "mcp_event_subscriptions"("routineId");
CREATE INDEX "mcp_event_subscriptions_spaceId_idx" ON "mcp_event_subscriptions"("spaceId");

ALTER TABLE "mcp_event_subscriptions" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "mcp_event_subscriptions_tenant" ON "mcp_event_subscriptions"
    USING ("spaceId" = current_setting('app.space_id', true) AND "userId" = current_setting('app.user_id', true));
CREATE POLICY "mcp_event_subscriptions_system" ON "mcp_event_subscriptions"
    USING ((SELECT app_rls_bypass()));

CREATE TABLE "mcp_event_deliveries" (
    "id" TEXT NOT NULL,
    "subscriptionId" TEXT NOT NULL,
    "routineId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "eventHash" TEXT NOT NULL,
    "timestamp" TEXT NOT NULL,
    "data" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "mcp_event_deliveries_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "mcp_event_deliveries_subscriptionId_fkey" FOREIGN KEY ("subscriptionId")
        REFERENCES "mcp_event_subscriptions"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "mcp_event_deliveries_subscriptionId_eventHash_key" ON "mcp_event_deliveries"("subscriptionId", "eventHash");
CREATE INDEX "mcp_event_deliveries_routineId_createdAt_idx" ON "mcp_event_deliveries"("routineId", "createdAt");

ALTER TABLE "mcp_event_deliveries" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "mcp_event_deliveries_tenant" ON "mcp_event_deliveries"
    USING ("spaceId" = current_setting('app.space_id', true) AND "userId" = current_setting('app.user_id', true));
CREATE POLICY "mcp_event_deliveries_system" ON "mcp_event_deliveries"
    USING ((SELECT app_rls_bypass()));
