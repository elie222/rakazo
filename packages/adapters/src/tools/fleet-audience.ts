import { ClientError } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  botVisibleWhere,
  groupVisibleWhere,
  lockSpaceGroup,
  sameAudience,
  sameAudienceWhere,
} from "@rakazo/db";
import { chatSpeakers } from "../messaging/chat-speakers.js";

export const FLEET_AUDIENCE_REFUSAL =
  "That bot or group isn't shared with the same people as this chat.";

/** Prisma filter for bots visible to the acting user and matching every speaker in this chat. */
export async function fleetAudienceBotsWhere(
  prisma: Pick<PrismaClient, "bot" | "spaceMember" | "thread" | "chatGroupMember">,
  run: { spaceId: string; userId: string; botId: string; threadId: string },
): Promise<Prisma.BotWhereInput> {
  const speakers = await chatSpeakers(prisma, run.botId, run.threadId);
  const audienceFilters = await Promise.all(
    speakers.map((speaker) => sameAudienceWhere(prisma, speaker)),
  );
  return {
    spaceId: run.spaceId,
    archivedAt: null,
    ...botVisibleWhere(run.userId),
    AND: audienceFilters,
  };
}

/** Prisma filter for groups whose every bot matches this chat's audience and is visible to the user. */
export async function fleetAudienceGroupsWhere(
  prisma: Pick<PrismaClient, "bot" | "spaceMember" | "thread" | "chatGroupMember">,
  run: { spaceId: string; userId: string; botId: string; threadId: string },
): Promise<Prisma.ChatGroupWhereInput> {
  const speakers = await chatSpeakers(prisma, run.botId, run.threadId);
  const audienceFilters = await Promise.all(
    speakers.map((speaker) => sameAudienceWhere(prisma, speaker)),
  );
  return {
    spaceId: run.spaceId,
    archivedAt: null,
    ...groupVisibleWhere(run.userId),
    members: { every: { bot: { AND: audienceFilters } } },
  };
}

/**
 * Re-checks inside an active transaction that every `targetBotIds` still matches the speaking
 * chat's audience, locking the source group (when not already held) and all involved bots in
 * canonical id order. Throws ClientError("CONFLICT") if sharing changed.
 */
export async function assertFleetBotAudience(
  tx: Prisma.TransactionClient,
  run: { spaceId: string; userId: string; botId: string; threadId: string },
  targetBotIds: string[],
  options: { lockSourceGroup?: boolean } = {},
): Promise<void> {
  if (options.lockSourceGroup !== false) {
    const source = await tx.thread.findUnique({
      where: { id: run.threadId },
      select: { groupId: true },
    });
    if (source?.groupId) await lockSpaceGroup(tx, run, source.groupId);
  }
  const speakers = await chatSpeakers(tx, run.botId, run.threadId);
  const allBotIds = [...new Set([...speakers, ...targetBotIds])].sort();
  for (const botId of allBotIds) {
    await tx.$queryRaw`SELECT id FROM "bots" WHERE id = ${botId} FOR NO KEY UPDATE`;
  }
  if (!(await sameAudience(tx, allBotIds, allBotIds[0]!))) {
    throw new ClientError("CONFLICT", FLEET_AUDIENCE_REFUSAL);
  }
}
