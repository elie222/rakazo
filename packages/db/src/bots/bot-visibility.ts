import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";

export const BOT_ACCESS_SPACE = "space";
export const BOT_ACCESS_SELECTED = "selected";
export type BotAccess = typeof BOT_ACCESS_SPACE | typeof BOT_ACCESS_SELECTED;

/**
 * The bots a person can see. A bot shared with its Space is visible to every member; a selected
 * bot only to the people listed on it, the person who made it and the Space's owners.
 */
export function botVisibleWhere(userId: string): Prisma.BotWhereInput {
  return {
    OR: [
      { access: BOT_ACCESS_SPACE },
      { userId },
      { members: { some: { userId } } },
      { space: { memberships: { some: { userId, role: { contains: "owner" } } } } },
    ],
  };
}

export function visibleBotsWhere(actor: Pick<Actor, "userId" | "spaceId">): Prisma.BotWhereInput {
  return { spaceId: actor.spaceId, ...botVisibleWhere(actor.userId) };
}

/** Groups a person can see: they must be able to see every bot in the group. */
export function groupVisibleWhere(userId: string): Prisma.ChatGroupWhereInput {
  return { members: { every: { bot: botVisibleWhere(userId) } } };
}

/** Artifacts a person may open: the Space's own files, and files of bots and groups they can see. */
export function visibleArtifactWhere(
  actor: Pick<Actor, "userId" | "spaceId">,
): Prisma.ArtifactWhereInput {
  return {
    AND: [
      { OR: [{ botId: null }, { bot: { is: visibleBotsWhere(actor) } }] },
      { OR: [{ groupId: null }, { group: { is: groupVisibleWhere(actor.userId) } }] },
    ],
  };
}

/** Pages a person may open: the Space's own pages, and pages of bots and groups they can see. */
export function visiblePageWhere(actor: Pick<Actor, "userId" | "spaceId">): Prisma.PageWhereInput {
  return {
    AND: [
      { OR: [{ botId: null }, { bot: { is: visibleBotsWhere(actor) } }] },
      { OR: [{ groupId: null }, { group: { is: groupVisibleWhere(actor.userId) } }] },
    ],
  };
}

/** Whether a person can still see a bot, as a cheap existence check for streams and workers. */
export async function canSeeBot(
  prisma: Pick<PrismaClient, "bot">,
  actor: Pick<Actor, "userId" | "spaceId">,
  botId: string,
): Promise<boolean> {
  const bot = await prisma.bot.findFirst({
    where: { id: botId, ...visibleBotsWhere(actor) },
    select: { id: true },
  });
  return Boolean(bot);
}

/** Whether a person can still see a group: every bot in it, checked without loading members. */
export async function canSeeGroup(
  prisma: Pick<PrismaClient, "chatGroup">,
  actor: Pick<Actor, "userId" | "spaceId">,
  groupId: string,
): Promise<boolean> {
  const group = await prisma.chatGroup.findFirst({
    where: { id: groupId, spaceId: actor.spaceId, ...groupVisibleWhere(actor.userId) },
    select: { id: true },
  });
  return Boolean(group);
}

/**
 * The bot or group a section can be filed under: one the person can see, and not archived.
 * Filing follows the same visibility rule as opening the chat or the bot itself.
 */
export async function visibleSectionTarget(
  prisma: Pick<PrismaClient, "bot" | "chatGroup">,
  actor: Pick<Actor, "userId" | "spaceId">,
  input: { botId?: string; groupId?: string },
): Promise<{ id: string } | null> {
  if (input.botId) {
    return prisma.bot.findFirst({
      where: { id: input.botId, ...visibleBotsWhere(actor), archivedAt: null },
      select: { id: true },
    });
  }
  if (!input.groupId) return null;
  return prisma.chatGroup.findFirst({
    where: {
      id: input.groupId,
      spaceId: actor.spaceId,
      ...groupVisibleWhere(actor.userId),
      archivedAt: null,
    },
    select: { id: true },
  });
}

/** Tickets a person can see: unassigned, or assigned to a bot they can see. */
export function ticketVisibleWhere(userId: string): Prisma.TicketWhereInput {
  return { OR: [{ assigneeBotId: null }, { assigneeBot: { is: botVisibleWhere(userId) } }] };
}

/**
 * Tickets a bot may read into its chat: unassigned, assigned to a bot the whole Space sees, to
 * itself, or to a bot with exactly the same audience as this one.
 */
export function botReadableTicketsWhere(
  botId: string | undefined,
  sameAudienceBots?: Prisma.BotWhereInput,
): Prisma.TicketWhereInput {
  return {
    OR: [
      { assigneeBotId: null },
      { assigneeBot: { is: { access: BOT_ACCESS_SPACE } } },
      ...(botId ? [{ assigneeBotId: botId }] : []),
      ...(sameAudienceBots ? [{ assigneeBot: { is: sameAudienceBots } }] : []),
    ],
  };
}

/** Each helper owns a distinct alias prefix, so nested subqueries never shadow each other. */
function alias(name: string) {
  return Prisma.raw(name);
}

/** SQL twin of botVisibleWhere: `bot` names a bots row, `userId` a value or column. */
export function botVisibleSql(bot: Prisma.Sql, userId: Prisma.Sql | string): Prisma.Sql {
  const user = typeof userId === "string" ? Prisma.sql`${userId}` : userId;
  const bm = alias("bvm");
  const sm = alias("bvs");
  return Prisma.sql`(${bot}.access = 'space'
    OR ${bot}."userId" = ${user}
    OR EXISTS (SELECT 1 FROM bot_members ${bm} WHERE ${bm}."botId" = ${bot}.id AND ${bm}."userId" = ${user})
    OR EXISTS (SELECT 1 FROM space_members ${sm} WHERE ${sm}."spaceId" = ${bot}."spaceId"
      AND ${sm}."userId" = ${user} AND ${sm}.role LIKE '%owner%'))`;
}

/** SQL twin of groupVisibleWhere. */
export function groupVisibleSql(group: Prisma.Sql, userId: Prisma.Sql | string): Prisma.Sql {
  const gm = alias("gvm");
  const gb = alias("gvb");
  return Prisma.sql`NOT EXISTS (SELECT 1 FROM chat_group_members ${gm} JOIN bots ${gb} ON ${gb}.id = ${gm}."botId"
    WHERE ${gm}."groupId" = ${group}.id AND NOT ${botVisibleSql(gb, userId)})`;
}

/**
 * True when everyone who can see the source bot can also see the `target` bots row, so what the
 * target says may be shown in the source bot's chat.
 */
export function audienceCoveredSql(
  sourceBotId: string | Prisma.Sql,
  target: Prisma.Sql,
): Prisma.Sql {
  const source = alias("acs");
  const member = alias("acm");
  return Prisma.sql`(${target}.access = 'space' OR EXISTS (
    SELECT 1 FROM bots ${source} WHERE ${source}.id = ${sourceBotId} AND ${source}.access = 'selected'
      AND ${botVisibleSql(target, Prisma.sql`${source}."userId"`)}
      AND NOT EXISTS (SELECT 1 FROM bot_members ${member} WHERE ${member}."botId" = ${source}.id
        AND NOT ${botVisibleSql(target, Prisma.sql`${member}."userId"`)})))`;
}

/**
 * True when exactly the same people see the source bot and the `target` bots row. Bots work
 * together only then: anything one says may reach the other's chat, and either may wake the other.
 */
export function sameAudienceSql(sourceBotId: string, target: Prisma.Sql): Prisma.Sql {
  const source = alias("sas");
  return Prisma.sql`(${audienceCoveredSql(sourceBotId, target)} AND EXISTS (
    SELECT 1 FROM bots ${source} WHERE ${source}.id = ${sourceBotId}
      AND ${audienceCoveredSql(Prisma.sql`${target}.id`, source)}))`;
}

/** Whether every bot speaking in a chat is seen by exactly the same people as the target. */
export async function sameAudience(
  prisma: { $queryRaw: PrismaClient["$queryRaw"] },
  sourceBotIds: string[],
  targetBotId: string,
): Promise<boolean> {
  const target = Prisma.raw("sat");
  for (const sourceBotId of sourceBotIds) {
    if (sourceBotId === targetBotId) continue;
    const rows = await prisma.$queryRaw<Array<{ ok: boolean }>>(
      Prisma.sql`SELECT ${sameAudienceSql(sourceBotId, target)} AS ok FROM bots ${target} WHERE ${target}.id = ${targetBotId}`,
    );
    if (rows[0]?.ok !== true) return false;
  }
  return true;
}

/** Whether the source bot's audience fits inside the target bot's (see audienceCoveredSql). */
export async function audienceCovered(
  prisma: { $queryRaw: PrismaClient["$queryRaw"] },
  sourceBotId: string,
  targetBotId: string,
): Promise<boolean> {
  const target = Prisma.raw("act");
  const rows = await prisma.$queryRaw<Array<{ ok: boolean }>>(
    Prisma.sql`SELECT ${audienceCoveredSql(sourceBotId, target)} AS ok FROM bots ${target} WHERE ${target}.id = ${targetBotId}`,
  );
  return rows[0]?.ok === true;
}

/**
 * Everyone who sees a bot shared with chosen people: its creator, its chosen people and the
 * Space's owners. Undefined when the whole Space sees it.
 */
export async function botAudience(
  prisma: Pick<PrismaClient, "bot" | "spaceMember">,
  botId: string,
): Promise<string[] | undefined> {
  const bot = await prisma.bot.findUnique({
    where: { id: botId },
    select: { spaceId: true, access: true, userId: true, members: { select: { userId: true } } },
  });
  if (bot?.access !== BOT_ACCESS_SELECTED) return undefined;
  const owners = await prisma.spaceMember.findMany({
    where: { spaceId: bot.spaceId, role: { contains: "owner" } },
    select: { userId: true },
  });
  return [
    ...new Set([
      bot.userId,
      ...bot.members.map((member) => member.userId),
      ...owners.map((owner) => owner.userId),
    ]),
  ];
}

/** SQL: everyone in `audience` (or the whole Space, when it is absent) sees the `bot` row. */
export function audienceSeesSql(audience: string[] | undefined, bot: Prisma.Sql): Prisma.Sql {
  if (audience === undefined) return Prisma.sql`${bot}.access = 'space'`;
  if (!audience.length) return Prisma.sql`FALSE`;
  return Prisma.sql`(${bot}.access = 'space' OR (${Prisma.join(
    audience.map((userId) => botVisibleSql(bot, userId)),
    " AND ",
  )}))`;
}

/**
 * Prisma form of sameAudienceSql for one source bot: the bots exactly the same people see. A bot
 * the whole Space sees matches every other such bot.
 */
export async function sameAudienceWhere(
  prisma: Pick<PrismaClient, "bot" | "spaceMember">,
  sourceBotId: string,
): Promise<Prisma.BotWhereInput> {
  const audience = await botAudience(prisma, sourceBotId);
  if (!audience) return { access: BOT_ACCESS_SPACE };
  return {
    access: BOT_ACCESS_SELECTED,
    userId: { in: audience },
    members: { every: { userId: { in: audience } } },
    AND: audience.map(botVisibleWhere),
  };
}

/**
 * The Space's other bots a bot may reach in a person's run: ones that person can see, shared
 * with the same people as the bot.
 */
export async function reachableBotsWhere(
  prisma: Pick<PrismaClient, "bot" | "spaceMember">,
  bot: { id: string; access: string },
  userId: string,
): Promise<Prisma.BotWhereInput> {
  return {
    ...botVisibleWhere(userId),
    AND: [
      bot.access === BOT_ACCESS_SELECTED
        ? await sameAudienceWhere(prisma, bot.id)
        : { access: BOT_ACCESS_SPACE },
    ],
  };
}

/**
 * Keeps the recipients who can see the chat (a bot or a group), evaluated through the single
 * visibility predicate.
 */
export async function visibleChatRecipients(
  prisma: Pick<PrismaClient, "bot" | "chatGroup">,
  spaceId: string,
  chat: { groupId: string | null; botId: string },
  recipients: string[],
): Promise<string[]> {
  if (!recipients.length) return [];
  const unique = [...new Set(recipients)];
  const checks = await Promise.all(
    unique.map(async (userId) => ({
      userId,
      ok: chat.groupId
        ? await canSeeGroup(prisma, { spaceId, userId }, chat.groupId)
        : await canSeeBot(prisma, { spaceId, userId }, chat.botId),
    })),
  );
  const allowed = new Set(checks.filter((check) => check.ok).map((check) => check.userId));
  return recipients.filter((userId) => allowed.has(userId));
}
