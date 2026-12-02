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

const SHARING_WIDEN_REFUSAL =
  "Widening this bot would show work from a bot its creator has not opened to these people. Ask that bot's creator or a Space owner to widen it too.";

const SHARING_HISTORY_REFUSAL =
  "This bot has read another chat or ticket, so widening it could show their private work. Keep it with the same people or start a new bot.";

/** Tools whose kept calls may have put another chat's or bot's work in this one. */
const CROSS_CHAT_READ_TOOLS = new Set([
  "search_history",
  "read_history",
  "board_tickets",
  "ticket_get",
]);

function callArguments(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return null;
  }
}

/** Whether a kept tool step could have read another chat, or a ticket filed on another bot. */
function stepReadsOtherChat(step: unknown, botId: string): boolean {
  if (!step || typeof step !== "object") return false;
  const { tool, calls } = step as { tool?: unknown; calls?: unknown };
  if (typeof tool !== "string" || !CROSS_CHAT_READ_TOOLS.has(tool)) return false;
  // Without kept arguments, the call cannot prove it stayed in this chat.
  if (!Array.isArray(calls) || calls.length === 0) return true;
  for (const call of calls) {
    if (!call || typeof call !== "object") return true;
    const args = callArguments((call as { arguments?: string }).arguments);
    if (!args) return true;
    if (tool === "search_history") {
      if (args.scope === "my_chats") return true;
      continue;
    }
    if (tool === "read_history") {
      if (typeof args.threadId === "string" && args.threadId.trim()) return true;
      continue;
    }
    if (tool === "board_tickets") {
      if (args.ownerBotId !== botId) return true;
      continue;
    }
    // ticket_get can name any ticket this bot may read, including another bot's.
    return true;
  }
  return false;
}

async function hasReadOtherChats(tx: Prisma.TransactionClient, botId: string): Promise<boolean> {
  const messages = await tx.message.findMany({
    where: { thread: { botId }, toolHistory: { not: null } },
    select: { toolHistory: true },
  });
  for (const message of messages) {
    if (!message.toolHistory) continue;
    let parsed: { steps?: unknown };
    try {
      parsed = JSON.parse(message.toolHistory) as { steps?: unknown };
    } catch {
      // An unreadable kept history cannot prove the bot stayed in its own chat.
      return true;
    }
    if (!Array.isArray(parsed.steps)) continue;
    if (parsed.steps.some((step) => stepReadsOtherChat(step, botId))) return true;
  }
  return false;
}

/** Bot-to-bot messages, files and tickets already filed on this bot. */
async function contributingBotIds(tx: Prisma.TransactionClient, botId: string): Promise<string[]> {
  const rows = await tx.$queryRaw<Array<{ botId: string | null }>>(Prisma.sql`
    SELECT DISTINCT elem->>'fromBotId' AS "botId"
    FROM messages m
    JOIN threads t ON t.id = m."threadId"
    CROSS JOIN LATERAL jsonb_array_elements(m.blocks) elem
    WHERE t."botId" = ${botId}
      AND elem ? 'fromBotId'
      AND elem->>'fromBotId' IS NOT NULL
    UNION
    SELECT DISTINCT r."botId" AS "botId"
    FROM artifacts a
    JOIN runs r ON r.id = a."runId"
    WHERE a."botId" = ${botId} AND r."botId" <> ${botId}
    UNION
    SELECT DISTINCT r."botId" AS "botId"
    FROM messages m
    JOIN threads t ON t.id = m."threadId"
    JOIN runs r ON r.id = m."runId"
    WHERE t."botId" = ${botId} AND r."botId" <> ${botId}
    UNION
    SELECT DISTINCT c."authorBotId" AS "botId"
    FROM ticket_comments c
    JOIN tickets t ON t.id = c."ticketId"
    WHERE t."assigneeBotId" = ${botId} AND c."authorBotId" IS NOT NULL
    UNION
    SELECT DISTINCT t."createdByBotId" AS "botId"
    FROM tickets t
    WHERE t."assigneeBotId" = ${botId} AND t."createdByBotId" IS NOT NULL
  `);
  return [
    ...new Set(
      rows.map((row) => row.botId).filter((id): id is string => Boolean(id) && id !== botId),
    ),
  ];
}

/**
 * A bot may only open its chat to more people when whoever can manage every bot that put work there
 * agrees. Otherwise widening would reveal a private bot's message, file or ticket to someone its
 * creator never chose. Source rows are locked in id order, like delivery.
 */
async function assertWideningKeepsBotContent(
  tx: Prisma.TransactionClient,
  bot: SharingBot,
  actor: Actor,
  actorIsOwner: boolean,
) {
  // History and ticket reads are not bot-to-bot messages, so their source bot is not on the row.
  // A read of another chat cannot be narrowed later, so this bot must stay with the same people.
  if (await hasReadOtherChats(tx, bot.id)) {
    throw new ClientError("CONFLICT", SHARING_HISTORY_REFUSAL);
  }
  const sourceIds = (await contributingBotIds(tx, bot.id)).sort();
  for (const sourceId of sourceIds)
    await tx.$queryRaw`SELECT id FROM bots WHERE id = ${sourceId} FOR NO KEY UPDATE`;
  if (!sourceIds.length) return;
  const sources = await tx.bot.findMany({
    where: { id: { in: sourceIds }, spaceId: bot.spaceId },
    select: { id: true, name: true, access: true, userId: true },
  });
  const byId = new Map(sources.map((source) => [source.id, source]));
  const unsafe: string[] = [];
  for (const sourceId of sourceIds) {
    const source = byId.get(sourceId);
    // A deleted bot's work can no longer be checked, so it cannot be opened to more people.
    if (!source) {
      unsafe.push("a deleted bot");
      continue;
    }
    if (source.access === "space") continue;
    // Its creator or a Space owner must open it too. The same person may create both bots, so a
    // pair that exchanged work can still be widened one after the other.
    if (source.userId === actor.userId || actorIsOwner) continue;
    unsafe.push(source.name);
  }
  if (unsafe.length) {
    throw new ClientError(
      "CONFLICT",
      `${SHARING_WIDEN_REFUSAL} (${[...new Set(unsafe)].join(", ")})`,
    );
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

    const current = await tx.bot.findFirst({
      where: { id: bot.id, ...visibleBotsWhere(actor) },
      select: { id: true, spaceId: true, name: true, userId: true, access: true },
    });
    if (!current) throw new IsolationError();
    // Hold the membership row while deciding: a departure cannot remove the owner's standing
    // between this read and the sharing update.
    const [membership] = await tx.$queryRaw<Array<{ role: string }>>`
      SELECT role FROM "space_members"
      WHERE "spaceId" = ${actor.spaceId} AND "userId" = ${actor.userId}
      FOR SHARE
    `;
    const actorIsOwner = Boolean(membership?.role.includes("owner"));
    if (current.userId !== actor.userId && !actorIsOwner) {
      throw new ClientError(
        "FORBIDDEN",
        "Only the bot's creator or a Space owner can change who it is shared with.",
      );
    }

    if (input.mode === SELECTED) {
      const computer = await tx.bot.findFirst({
        where: { id: current.id },
        select: { computer: { select: { scope: true } } },
      });
      if (computer?.computer?.scope !== "dedicated") {
        throw new ClientError(
          "CONFLICT",
          `Give ${current.name} its own computer before sharing it with only some people. A Team Computer's files are shared by everyone in the Space.`,
        );
      }
      await assertMembersInSpace(tx, actor.spaceId, memberIds);
    }

    const owners = await tx.spaceMember.findMany({
      where: { spaceId: actor.spaceId, role: { contains: "owner" } },
      select: { userId: true },
    });
    const ownerIds = owners.map((owner) => owner.userId);
    const currentMembers = await tx.botMember.findMany({
      where: { botId: current.id },
      select: { userId: true },
    });
    const widening =
      input.mode === "space"
        ? current.access !== "space"
        : current.access === "selected" &&
          memberIds.some((userId) => !currentMembers.some((member) => member.userId === userId));
    if (widening) await assertWideningKeepsBotContent(tx, current, actor, actorIsOwner);

    await tx.bot.update({
      where: { id: current.id },
      data: { access: input.mode, screenGeneration: { increment: 1 } },
    });
    if (input.mode !== SELECTED) return;
    // A routine belongs to the person who made it. Someone who can no longer see the bot, or a
    // group this change hides from them, must not keep waking work on a schedule.
    const allowed = new Set([current.userId, ...memberIds, ...ownerIds]);
    await tx.routine.updateMany({
      where: {
        userId: { notIn: [...allowed] },
        OR: [{ botId: bot.id }, { thread: { group: { members: { some: { botId: bot.id } } } } }],
      },
      data: { active: false, nextRunAt: null, resumeOnRestore: false },
    });
    await tx.botMember.deleteMany({
      where: { botId: current.id, userId: { notIn: memberIds } },
    });
    if (memberIds.length > 0) {
      await tx.botMember.createMany({
        data: memberIds.map((userId) => ({
          botId: current.id,
          spaceId: actor.spaceId,
          userId,
        })),
        skipDuplicates: true,
      });
    }
  });

  return sharingOf(prisma, { ...bot, access: input.mode }, true);
}
