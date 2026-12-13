ALTER TABLE "bots" ADD COLUMN "access" TEXT NOT NULL DEFAULT 'space';
ALTER TABLE "bots" ADD COLUMN "spaceRole" TEXT NOT NULL DEFAULT 'editor';
ALTER TABLE "bots" ADD CONSTRAINT "bots_access_check" CHECK ("access" IN ('space', 'selected'));
ALTER TABLE "bots" ADD CONSTRAINT "bots_spaceRole_check" CHECK ("spaceRole" IN ('editor', 'user'));

CREATE UNIQUE INDEX "bots_id_spaceId_key" ON "bots"("id", "spaceId");

CREATE TABLE "bot_members" (
    "spaceId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'user',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bot_members_pkey" PRIMARY KEY ("botId", "userId"),
    CONSTRAINT "bot_members_role_check" CHECK ("role" IN ('editor', 'user')),
    CONSTRAINT "bot_members_botId_spaceId_fkey" FOREIGN KEY ("botId", "spaceId") REFERENCES "bots"("id", "spaceId") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "bot_members_spaceId_userId_fkey" FOREIGN KEY ("spaceId", "userId") REFERENCES "space_members"("spaceId", "userId") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "bot_members_spaceId_userId_idx" ON "bot_members"("spaceId", "userId");

ALTER TABLE "bot_members" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "bot_members_tenant" ON "bot_members"
    USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
CREATE POLICY "bot_members_system" ON "bot_members"
    USING ((SELECT app_rls_bypass()));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "bot_members" TO rakazo_app;
  END IF;
END $$;
