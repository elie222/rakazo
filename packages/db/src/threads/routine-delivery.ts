import type { MessageBlock, RoutineDelivery } from "@rakazo/contracts";
import {
  disabledBuiltinToolSet,
  GROUP_MEMBER_MIN,
  Id,
  RoutineDeliverySchema,
} from "@rakazo/contracts";
import { BOT_MESSAGE_MAX_LENGTH, ClientError } from "@rakazo/core";
import { assertCanChangeBot } from "../bots/member-threads.js";
import { Prisma } from "../database/client.js";
import { readJsonColumn } from "../database/json-column.js";
import { writeGroupPost } from "./group-post.js";

type Source = { spaceId: string; botId: string; userId: string; threadId: string };
const StoredDelivery = RoutineDeliverySchema.safeExtend({ sourceThreadId: Id });

export function routineDelivery(value: unknown, id: string, table: "routines" | "runs") {
  if (value == null) return null;
  return readJsonColumn(
    StoredDelivery,
    value,
    {
      table,
      id,
      column: table === "runs" ? "routineDelivery" : "resultDelivery",
    },
    "reject",
  );
}

/** The editor and the final write require the same chat, editor access and active group members.
 * Lock groups before reading their membership, following the order of group edits and deletion. */
async function lockDestinations(tx: Prisma.TransactionClient, source: Source, groupIds: string[]) {
  const { spaceId, botId, userId, threadId } = source;
  const origin = await tx.thread.findFirst({
    where: { id: threadId, spaceId },
    select: { groupId: true, botId: true, memberBotId: true, memberUserId: true },
  });
  if (!origin) return null;
  const ids = origin.groupId ? [...groupIds, origin.groupId] : groupIds;
  const groups = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM chat_groups WHERE "spaceId" = ${spaceId} AND "archivedAt" IS NULL
      AND id IN (${Prisma.join(ids)}) ORDER BY id FOR NO KEY UPDATE`;

  const [editor] = await tx.$queryRaw<
    {
      userId: string;
      spaceRole: string;
      conversationMode: string;
      disabledBuiltinTools: string[];
    }[]
  >`
    SELECT b."userId", b."spaceRole", b."conversationMode", b."disabledBuiltinTools"
    FROM bots b JOIN space_members sm ON sm."spaceId" = b."spaceId"
    JOIN "user" u ON u.id = sm."userId"
    WHERE b.id = ${botId} AND b."spaceId" = ${spaceId} AND sm."userId" = ${userId}
      AND b."archivedAt" IS NULL AND b.access = 'space' AND u."deactivatedAt" IS NULL
    FOR NO KEY UPDATE OF b FOR SHARE OF sm, u`;
  if (!editor) return null;
  try {
    await assertCanChangeBot(tx, source, editor, { ignorePrivateMode: true });
  } catch (error) {
    if (error instanceof ClientError) return null;
    throw error;
  }
  if (
    !origin.groupId &&
    (editor.conversationMode === "private"
      ? origin.memberUserId !== userId || origin.memberBotId !== botId
      : origin.botId !== botId || origin.memberUserId !== null)
  )
    return null;
  if (!groups.length && origin.groupId) return null;
  const allowPosts = !disabledBuiltinToolSet(editor.disabledBuiltinTools).has("message_group");
  if (!origin.groupId && (!groups.length || !allowPosts))
    return { originalGroup: null, targets: [] };
  const members = await tx.$queryRaw<{ groupId: string; threadId: string; botId: string }[]>`
    SELECT m."groupId", t.id AS "threadId", m."botId"
    FROM chat_group_members m
    JOIN threads t ON t."groupId" = m."groupId" AND t."spaceId" = ${spaceId}
    JOIN bots b ON b.id = m."botId" AND b."spaceId" = ${spaceId}
    WHERE m."groupId" IN (${Prisma.join(groups.map((g) => g.id))})
      AND b."archivedAt" IS NULL AND t."memberUserId" IS NULL
    ORDER BY m."groupId", m."botId" FOR SHARE OF m, b, t`;
  const eligible = members.filter(
    (m) =>
      m.botId === botId &&
      members.filter((other) => other.groupId === m.groupId).length >= GROUP_MEMBER_MIN,
  );
  if (origin.groupId && !eligible.some((m) => m.threadId === threadId)) return null;
  return {
    originalGroup: origin.groupId,
    targets: allowPosts ? eligible.filter((m) => m.threadId !== threadId) : [],
  };
}

export async function authorizeRoutineDelivery(
  tx: Prisma.TransactionClient,
  source: Source,
  delivery: RoutineDelivery,
) {
  if (!delivery.groupIds.length) return Prisma.DbNull;
  const locked = await lockDestinations(tx, source, delivery.groupIds);
  const groupIds = delivery.groupIds.filter((id) => id !== locked?.originalGroup);
  if (!locked || locked.targets.length !== groupIds.length) {
    throw new ClientError(
      "BAD_REQUEST",
      "A selected group is unavailable. Review the destinations.",
    );
  }
  if (!groupIds.length) return Prisma.DbNull;
  return {
    groupIds,
    sourceThreadId: source.threadId,
    originalChat: delivery.originalChat || groupIds.length < delivery.groupIds.length,
  };
}

/** The fenced terminal transition, all group posts and the outcome commit together. */
export async function postRoutineResult(
  tx: Prisma.TransactionClient,
  source: Source & { runId: string; routineId: string | null },
  delivery: RoutineDelivery & { sourceThreadId: string },
  blocks: MessageBlock[],
) {
  const { runId, routineId, botId, userId, spaceId, threadId } = source;
  // Only final prose after the last tool step. Never copy file blocks, cards or the transcript.
  const text = blocks
    .slice(blocks.findLastIndex((b) => b.kind === "steps") + 1)
    .flatMap((b) => (b.kind === "text" ? [b.text] : []))
    .join("\n\n")
    .trim();
  const posts: Awaited<ReturnType<typeof writeGroupPost>>[] = [];
  let originalChat = false;
  if (routineId && delivery.sourceThreadId === threadId) {
    const [current] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM routines WHERE id = ${routineId} AND "spaceId" = ${spaceId}
        AND "botId" = ${botId} AND "userId" = ${userId}
        AND "resultDelivery" = ${JSON.stringify(delivery)}::jsonb FOR SHARE`;
    if (current) {
      const locked = await lockDestinations(tx, source, delivery.groupIds);
      originalChat = Boolean(locked && delivery.originalChat);
      if (locked && text && text.length <= BOT_MESSAGE_MAX_LENGTH)
        for (const target of locked.targets) {
          posts.push(
            await writeGroupPost(
              tx,
              { ...target, spaceId },
              [{ kind: "text", text }],
              `routine-result:${runId}`,
            ),
          );
        }
    }
  }
  await tx.run.update({ where: { id: runId }, data: { routineGroupsPosted: posts.length } });
  return { posts, originalChat };
}
