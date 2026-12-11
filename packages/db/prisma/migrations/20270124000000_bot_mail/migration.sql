-- Additive: previous release ignores the new nullable columns and tables.
ALTER TABLE "bot_email_messages" ADD COLUMN "threadId" TEXT;
ALTER TABLE "bot_email_messages" ADD COLUMN "readAt" TIMESTAMP(3);
ALTER TABLE "bot_email_messages" ADD COLUMN "archivedAt" TIMESTAMP(3);
ALTER TABLE "bot_email_messages" ADD COLUMN "handledRunId" TEXT;

UPDATE "bot_email_messages" SET "threadId" = "id" WHERE "threadId" IS NULL;
UPDATE "bot_email_messages" SET "readAt" = "receivedAt" WHERE "sent" = true AND "readAt" IS NULL;

CREATE TABLE "email_labels" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "color" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_labels_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "bot_email_message_labels" (
    "messageId" TEXT NOT NULL,
    "labelId" TEXT NOT NULL,
    "runId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bot_email_message_labels_pkey" PRIMARY KEY ("messageId","labelId")
);

CREATE INDEX "bot_email_messages_botId_threadId_receivedAt_idx" ON "bot_email_messages"("botId", "threadId", "receivedAt");
CREATE INDEX "bot_email_messages_botId_messageId_idx" ON "bot_email_messages"("botId", "messageId");
CREATE INDEX "bot_email_messages_botId_receivedAt_active_idx" ON "bot_email_messages" ("botId", "receivedAt" DESC) WHERE "archivedAt" IS NULL;

CREATE UNIQUE INDEX "email_labels_botId_name_key" ON "email_labels"("botId", "name");
CREATE INDEX "email_labels_spaceId_botId_idx" ON "email_labels"("spaceId", "botId");
CREATE INDEX "bot_email_message_labels_labelId_idx" ON "bot_email_message_labels"("labelId");

ALTER TABLE "email_labels" ADD CONSTRAINT "email_labels_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "email_labels" ADD CONSTRAINT "email_labels_botId_fkey" FOREIGN KEY ("botId") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "bot_email_message_labels" ADD CONSTRAINT "bot_email_message_labels_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "bot_email_messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "bot_email_message_labels" ADD CONSTRAINT "bot_email_message_labels_labelId_fkey" FOREIGN KEY ("labelId") REFERENCES "email_labels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "email_labels" TO rakazo_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON "bot_email_message_labels" TO rakazo_app;
  END IF;
END $$;

ALTER TABLE "email_labels" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "email_labels_tenant" ON "email_labels"
    USING (
      "spaceId" = NULLIF(current_setting('app.space_id', true), '')
      AND EXISTS (
        SELECT 1 FROM "bots" b
        WHERE b."id" = "email_labels"."botId"
          AND b."spaceId" = "email_labels"."spaceId"
      )
    );
CREATE POLICY "email_labels_system" ON "email_labels"
    USING ((SELECT app_rls_bypass()));

ALTER TABLE "bot_email_message_labels" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "bot_email_message_labels_tenant" ON "bot_email_message_labels"
    USING (EXISTS (
      SELECT 1 FROM "bot_email_messages" m
      INNER JOIN "email_labels" l
        ON l."id" = "bot_email_message_labels"."labelId"
       AND l."spaceId" = m."spaceId"
       AND l."botId" = m."botId"
      WHERE m."id" = "bot_email_message_labels"."messageId"
        AND m."spaceId" = NULLIF(current_setting('app.space_id', true), '')
    ));
CREATE POLICY "bot_email_message_labels_system" ON "bot_email_message_labels"
    USING ((SELECT app_rls_bypass()));
