import type { Actor, BotShareMode, BotSharing, SetBotSharingInput } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { IsolationError, Prisma, visibleBotsWhere } from "@rakazo/db";

const SELECTED: BotShareMode = "selected";

type SharingBot = {
  id: string;
  spaceId: string;
  name: string;
  userId: string;
  access: string;
};

async function loadSharingBot(
  prisma: PrismaClient,
  actor: Actor,
  botId: string,
): Promise<SharingBot> {
  const bot = await prisma.bot.findFirst({
    where: { id: botId, ...visibleBotsWhere(actor) },
    select: { id: true, spaceId: true, name: true, userId: true, access: true },
  });
  if (!bot) throw new IsolationError();
  return bot;
}

/** Only the person who made a bot and the Space's owners decide who it is shared with. */
async function canManageSharing(
  prisma: PrismaClient,
  actor: Actor,
  bot: SharingBot,
): Promise<boolean> {
  if (bot.userId === actor.userId) return true;
  const owner = await prisma.spaceMember.findFirst({
    where: { spaceId: actor.spaceId, userId: actor.userId, role: { contains: "owner" } },
    select: { id: true },
  });
  return Boolean(owner);
}

async function sharingOf(
  prisma: PrismaClient,
  bot: SharingBot,
  canManage: boolean,
): Promise<BotSharing> {
  const [members, owners] = await Promise.all([
    prisma.botMember.findMany({
      where: { botId: bot.id },
      select: { userId: true },
      orderBy: { createdAt: "asc" },
    }),
    prisma.spaceMember.findMany({
      where: { spaceId: bot.spaceId, role: { contains: "owner" } },
      select: { userId: true },
    }),
  ]);
  return {
    mode: bot.access === SELECTED ? SELECTED : "space",
    memberIds: members.map((member) => member.userId),
    alwaysIds: [...new Set([bot.userId, ...owners.map((owner) => owner.userId)])],
    canManage,
  };
}

export async function getBotSharing(
  prisma: PrismaClient,
  actor: Actor,
  botId: string,
): Promise<BotSharing> {
  const bot = await loadSharingBot(prisma, actor, botId);
  return sharingOf(prisma, bot, await canManageSharing(prisma, actor, bot));
}

async function assertMembersInSpace(
  prisma: Pick<PrismaClient, "spaceMember">,
  spaceId: string,
  memberIds: string[],
) {
  if (!memberIds.length) return;
  const members = await prisma.spaceMember.findMany({
    where: { spaceId, userId: { in: memberIds } },
    select: { userId: true },
  });
  const found = new Set(members.map((member) => member.userId));
  if (memberIds.some((userId) => !found.has(userId))) {
    throw new ClientError(
      "BAD_REQUEST",
      "Some of the people chosen are not in this Space. Reload the member list and try again.",
    );
  }
}

/**
 * Refuses a sharing request before anything else moves for it, such as a bot's computer.
 * `setBotSharing` checks the same things again under the bot's lock.
 */
export async function assertBotSharingChange(
  prisma: PrismaClient,
  actor: Actor,
  input: SetBotSharingInput,
): Promise<void> {
  const bot = await loadSharingBot(prisma, actor, input.botId);
  if (!(await canManageSharing(prisma, actor, bot))) {
    throw new ClientError(
      "FORBIDDEN",
      "Only the bot's creator or a Space owner can change who it is shared with.",
    );
  }
  if (input.mode === SELECTED) {
    await assertMembersInSpace(prisma, actor.spaceId, [...new Set(input.memberIds)]);
  }
}

export async function setBotSharing(
  prisma: PrismaClient,
  actor: Actor,
  input: SetBotSharingInput,
): Promise<BotSharing> {
  const bot = await loadSharingBot(prisma, actor, input.botId);
  if (!(await canManageSharing(prisma, actor, bot))) {
    throw new ClientError(
      "FORBIDDEN",
      "Only the bot's creator or a Space owner can change who it is shared with.",
    );
  }
  const memberIds = [...new Set(input.memberIds)];

  await prisma.$transaction(async (tx) => {
    // Serialise with bot-to-bot delivery and ticket handoffs, which hold this row while they check
    // that the audience still fits. FOR NO KEY UPDATE still lets a new row's foreign key check.
    await tx.$queryRaw(Prisma.sql`SELECT id FROM "bots" WHERE id = ${bot.id} FOR NO KEY UPDATE`);

    if (input.mode === SELECTED) {
      const computer = await tx.bot.findFirst({
        where: { id: bot.id },
        select: { computer: { select: { scope: true } } },
      });
      if (computer?.computer?.scope !== "dedicated") {
        throw new ClientError(
          "CONFLICT",
          `Give ${bot.name} its own computer before sharing it with only some people. A Team Computer's files are shared by everyone in the Space.`,
        );
      }
      await assertMembersInSpace(tx, actor.spaceId, memberIds);
    }

    const owners = await tx.spaceMember.findMany({
      where: { spaceId: actor.spaceId, role: { contains: "owner" } },
      select: { userId: true },
    });

    await tx.bot.update({
      where: { id: bot.id },
      data: { access: input.mode, screenGeneration: { increment: 1 } },
    });
    if (input.mode !== SELECTED) return;
    // A routine belongs to the person who made it. Someone who can no longer see the bot, or a
    // group this change hides from them, must not keep waking work on a schedule.
    const allowed = new Set([bot.userId, ...memberIds, ...owners.map((owner) => owner.userId)]);
    await tx.routine.updateMany({
      where: {
        userId: { notIn: [...allowed] },
        OR: [{ botId: bot.id }, { thread: { group: { members: { some: { botId: bot.id } } } } }],
      },
      data: { active: false, nextRunAt: null, resumeOnRestore: false },
    });
    await tx.botMember.deleteMany({
      where: { botId: bot.id, userId: { notIn: memberIds } },
    });
    if (memberIds.length > 0) {
      await tx.botMember.createMany({
        data: memberIds.map((userId) => ({
          botId: bot.id,
          spaceId: actor.spaceId,
          userId,
        })),
        skipDuplicates: true,
      });
    }
  });

  return sharingOf(prisma, { ...bot, access: input.mode }, true);
}
