ALTER TABLE "threads" ADD COLUMN "sideChatOfMessageId" TEXT;
ALTER TABLE "threads" ADD CONSTRAINT "threads_sideChatOfMessageId_fkey"
  FOREIGN KEY ("sideChatOfMessageId") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
CREATE INDEX "threads_sideChatOfMessageId_idx" ON "threads" ("sideChatOfMessageId");

ALTER TABLE "threads"
  DROP CONSTRAINT "threads_owner_chk",
  DROP CONSTRAINT "threads_member_pair_chk",
  ADD CONSTRAINT "threads_owner_chk" CHECK (
    num_nonnulls("botId", "groupId", "externalConversationId", "helperBotId", "memberBotId", "sideChatOfMessageId") = 1
  ) NOT VALID,
  ADD CONSTRAINT "threads_member_pair_chk" CHECK (
    ("memberUserId" IS NOT NULL) = ("memberBotId" IS NOT NULL OR "sideChatOfMessageId" IS NOT NULL)
    OR "helperBotId" IS NOT NULL
  ) NOT VALID;
