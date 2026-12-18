import { GROUP_MEMBER_MIN } from "@rakazo/contracts";
import { GUEST_ROLE } from "../billing/billing.js";
import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";
import { runAsSystem } from "../database/row-security.js";
import { inboxOrganizations } from "../spaces/personal-organization.js";
import { homeOrganizationId } from "../spaces/spaces.js";

/** Matches thread `t` with read state `r` when the inbox lists it as unread. */
const unreadInboxChat = Prisma.sql`r.unread
    -- A snoozed chat leaves the inbox until it wakes, so it doesn't count either.
    AND (r."snoozedUntil" IS NULL OR r."snoozedUntil" <= now())
    AND t."externalConversationId" IS NULL
    AND (
      EXISTS (SELECT 1 FROM bots b WHERE b.id = t."botId"
        AND b."spaceId" = t."spaceId" AND b."archivedAt" IS NULL
        AND b."conversationMode" = 'shared'
        AND (b."access" = 'space' OR b."userId" = r."userId" OR m.role LIKE '%owner%'
          OR EXISTS (SELECT 1 FROM bot_members bm WHERE bm."botId" = b.id AND bm."spaceId" = b."spaceId" AND bm."userId" = r."userId")))
      -- A private bot lists each member's own chat in place of the shared one.
      OR (t."memberUserId" = r."userId" AND EXISTS (SELECT 1 FROM bots b WHERE b.id = t."memberBotId"
        AND b."spaceId" = t."spaceId" AND b."archivedAt" IS NULL
        AND b."conversationMode" = 'private'
        AND (b."access" = 'space' OR b."userId" = r."userId" OR m.role LIKE '%owner%'
          OR EXISTS (SELECT 1 FROM bot_members bm WHERE bm."botId" = b.id AND bm."spaceId" = b."spaceId" AND bm."userId" = r."userId"))))
      OR EXISTS (SELECT 1 FROM chat_groups g WHERE g.id = t."groupId"
        AND g."spaceId" = t."spaceId" AND g."archivedAt" IS NULL
        AND (SELECT count(*) FROM chat_group_members gm JOIN bots b ON b.id = gm."botId"
          WHERE gm."groupId" = g.id AND b."archivedAt" IS NULL) >= ${GROUP_MEMBER_MIN})
    )`;

/**
 * Counts the chats unread for this person that the inbox lists: every chat in each Space the
 * sidebar shows around this one, including those shared with them as a guest.
 */
export function countUnreadInboxChats(
  prisma: PrismaClient,
  { userId, spaceId }: { userId: string; spaceId: string },
): Promise<number> {
  // Cross-Space RLS bypass is restricted to this user's memberships.
  return runAsSystem("count unread inbox chats across the member's Spaces", async () => {
    const organizationId = await homeOrganizationId(prisma, { userId, spaceId });
    const organizations = await inboxOrganizations(prisma, userId, organizationId);
    const ids = organizations ? [...organizations.keys()] : [organizationId];
    const [result] = await prisma.$queryRaw<Array<{ count: number }>>`
      WITH member_spaces AS (
        SELECT m."spaceId", m.role FROM space_members m
        JOIN member o ON o."organizationId" = m."organizationId" AND o."userId" = m."userId"
        WHERE m."userId" = ${userId}
          AND (m."organizationId" = ANY(${ids}::text[]) OR o.role = ${GUEST_ROLE})
      )
      SELECT count(*)::int AS count FROM threads t
      JOIN member_spaces m ON m."spaceId" = t."spaceId"
      JOIN thread_reads r ON r."threadId" = t.id AND r."userId" = ${userId}
      WHERE ${unreadInboxChat}`;
    return result?.count ?? 0;
  });
}

/** The organizations, among those whose Spaces `userId` is a member of, with an unread inbox chat. */
export function organizationsWithUnread(
  prisma: PrismaClient,
  userId: string,
): Promise<Set<string>> {
  // Cross-Space RLS bypass is restricted to this user's memberships.
  return runAsSystem("find the member's organizations with unread chats", async () => {
    const rows = await prisma.$queryRaw<Array<{ organizationId: string }>>`
      SELECT DISTINCT m."organizationId" FROM space_members m
      JOIN spaces s ON s.id = m."spaceId" AND s."deletingAt" IS NULL
      JOIN thread_reads r ON r."spaceId" = m."spaceId" AND r."userId" = m."userId"
      JOIN threads t ON t.id = r."threadId"
      WHERE m."userId" = ${userId} AND ${unreadInboxChat}`;
    return new Set(rows.map((row) => row.organizationId));
  });
}
