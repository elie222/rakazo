-- Additive: development task threads belong to their owner alone, reusing private-per-member row security.
ALTER TABLE "threads" DROP CONSTRAINT "threads_member_pair_chk";
ALTER TABLE "threads" ADD CONSTRAINT "threads_member_pair_chk" CHECK (
  ("memberBotId" IS NULL OR "memberUserId" IS NOT NULL)
  AND ("devTaskBotId" IS NULL OR "memberUserId" IS NOT NULL)
  AND ("memberUserId" IS NULL OR "memberBotId" IS NOT NULL OR "helperBotId" IS NOT NULL OR "devTaskBotId" IS NOT NULL)
) NOT VALID;

UPDATE "threads" t
SET "memberUserId" = COALESCE(
  (SELECT dt."ownerUserId" FROM "dev_tasks" dt WHERE dt."threadId" = t."id"),
  t."userId"
)
WHERE t."devTaskBotId" IS NOT NULL
  AND t."memberUserId" IS NULL;
