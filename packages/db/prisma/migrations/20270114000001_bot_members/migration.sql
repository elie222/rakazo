-- AlterTable
ALTER TABLE "bots" ADD COLUMN "access" TEXT NOT NULL DEFAULT 'space';

-- CreateIndex
CREATE UNIQUE INDEX "bots_spaceId_id_key" ON "bots"("spaceId", "id");

-- CreateTable
CREATE TABLE "bot_members" (
  "id" TEXT NOT NULL,
  "botId" TEXT NOT NULL,
  "spaceId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "bot_members_botId_userId_key" ON "bot_members"("botId", "userId");

-- CreateIndex
CREATE INDEX "bot_members_userId_botId_idx" ON "bot_members"("userId", "botId");

-- AddForeignKey
ALTER TABLE "bot_members" ADD CONSTRAINT "bot_members_spaceId_botId_fkey" FOREIGN KEY ("spaceId", "botId") REFERENCES "bots"("spaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bot_members" ADD CONSTRAINT "bot_members_spaceId_userId_fkey" FOREIGN KEY ("spaceId", "userId") REFERENCES "space_members"("spaceId", "userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- Row-level security, in the shape of 20261022120000_row_level_security_tenant_tables.
ALTER TABLE "bot_members" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "bot_members_system" ON "bot_members"
  USING ((SELECT app_rls_bypass()));
CREATE POLICY "bot_members_tenant" ON "bot_members"
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
