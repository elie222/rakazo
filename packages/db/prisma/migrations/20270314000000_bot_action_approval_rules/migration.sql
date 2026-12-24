-- Additive: a separate table, so the previous release never reads a bot's rule as one for every bot.
CREATE TABLE "bot_action_approval_rules" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "effect" TEXT NOT NULL,
    "matchKind" TEXT NOT NULL,
    "matchValue" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bot_action_approval_rules_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "bot_action_approval_rules_botId_spaceId_fkey" FOREIGN KEY ("botId", "spaceId") REFERENCES "bots"("id", "spaceId") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "bot_action_approval_rules_spaceId_userId_fkey" FOREIGN KEY ("spaceId", "userId") REFERENCES "space_members"("spaceId", "userId") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "bot_action_approval_rules_botId_userId_effect_matchKind_mat_key" ON "bot_action_approval_rules"("botId", "userId", "effect", "matchKind", "matchValue");
CREATE INDEX "bot_action_approval_rules_spaceId_userId_idx" ON "bot_action_approval_rules"("spaceId", "userId");

ALTER TABLE "bot_action_approval_rules" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "bot_action_approval_rules_tenant" ON "bot_action_approval_rules"
    USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
CREATE POLICY "bot_action_approval_rules_system" ON "bot_action_approval_rules"
    USING ((SELECT app_rls_bypass()));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "bot_action_approval_rules" TO rakazo_app;
  END IF;
END $$;
