import { Prisma } from "../database/client.js";

export const ownerChat = Prisma.sql`FROM runs r
      JOIN spaces s ON s.id = r."spaceId" AND s."deletingAt" IS NULL AND s."pausedAt" IS NULL
      JOIN space_members m ON m."spaceId" = s.id AND m."userId" = r."userId"
      JOIN "user" u ON u.id = m."userId" AND u."deactivatedAt" IS NULL AND NOT u."accountTeardownStarted"
      JOIN bots b ON b.id = r."botId" AND b."spaceId" = s.id AND b."userId" = u.id
      JOIN threads t ON t.id = r."threadId" AND t."spaceId" = s.id AND t."userId" = u.id
      JOIN messages src ON src.id = r."sourceMessageId" AND src."threadId" = t.id
        AND src.role = 'user' AND src."authorUserId" = u.id`;
export const ownerChatScope = (
  tool: string,
) => Prisma.sql`AND r.trigger IN ('user', 'follow_up') AND r."delegatedFromRunId" IS NULL AND r."routineId" IS NULL
        AND b."archivedAt" IS NULL AND NOT (${tool} = ANY(b."disabledBuiltinTools"))
        AND t."groupId" IS NULL AND t."helperBotId" IS NULL AND t."externalConversationId" IS NULL
        AND (
          (b."conversationMode" = 'private' AND t."memberBotId" = b.id AND t."memberUserId" = u.id)
          OR (b."conversationMode" = 'shared' AND t."botId" = b.id AND t."memberUserId" IS NULL
            AND NOT EXISTS (SELECT 1 FROM space_members p WHERE p."spaceId" = s.id AND p."userId" <> u.id))
        )
        AND NOT EXISTS (
          SELECT 1 FROM steering_messages sm
          WHERE sm."runId" = r.id AND sm."claimedAt" IS NOT NULL
            AND (sm."originTrigger" IS NOT NULL OR sm."userId" <> u.id)
        )`;

// Keep full database precision. The inserting transaction distinguishes even equal timestamps
// and legacy grants without an activation time. The version also pins the labels the owner saw.
export const phoneGrantVersionSql = Prisma.sql`encode(sha256(convert_to(jsonb_build_array(
  d.id, d."sessionId", d.name, d.alias, g.action, g.xmin::text,
  extract(epoch FROM g."activatedAt")
)::text, 'UTF8')), 'hex')`;
