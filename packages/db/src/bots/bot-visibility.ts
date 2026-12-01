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

/** Artifacts a person may open: the Space's own files, and files made by a bot they can see. */
export function visibleArtifactWhere(
  actor: Pick<Actor, "userId" | "spaceId">,
): Prisma.ArtifactWhereInput {
  return {
    OR: [{ botId: null }, { bot: { is: visibleBotsWhere(actor) } }],
  };
}

/** Groups a person can see: they must be able to see every bot in the group. */
export function groupVisibleWhere(userId: string): Prisma.ChatGroupWhereInput {
  return { members: { every: { bot: botVisibleWhere(userId) } } };
}

/** Tickets a person can see: unassigned, or assigned to a bot they can see. */
export function ticketVisibleWhere(userId: string): Prisma.TicketWhereInput {
  return { OR: [{ assigneeBotId: null }, { assigneeBot: { is: botVisibleWhere(userId) } }] };
}

/**
 * Tickets a bot may read into its chat: unassigned, assigned to a bot the whole Space sees, or
 * assigned to itself. Anything narrower could show a ticket to people outside its assignee.
 */
export function botReadableTicketsWhere(botId: string | undefined): Prisma.TicketWhereInput {
  return {
    OR: [
      { assigneeBotId: null },
      { assigneeBot: { is: { access: BOT_ACCESS_SPACE } } },
      ...(botId ? [{ assigneeBotId: botId }] : []),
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
 * True when everyone who can see the source bot can also see the target bot, so what the target
 * says may be shown in the source bot's chat. `target` names a bots row.
 */
export function audienceCoveredSql(sourceBotId: string, target: Prisma.Sql): Prisma.Sql {
  const source = alias("acs");
  const member = alias("acm");
  return Prisma.sql`(${target}.access = 'space' OR EXISTS (
    SELECT 1 FROM bots ${source} WHERE ${source}.id = ${sourceBotId} AND ${source}.access = 'selected'
      AND ${botVisibleSql(target, Prisma.sql`${source}."userId"`)}
      AND NOT EXISTS (SELECT 1 FROM bot_members ${member} WHERE ${member}."botId" = ${source}.id
        AND NOT ${botVisibleSql(target, Prisma.sql`${member}."userId"`)})))`;
}

/** audienceCoveredSql for a group: the source's audience must fit inside every member bot's. */
export function groupAudienceCoveredSql(sourceBotId: string, group: Prisma.Sql): Prisma.Sql {
  const gm = alias("gam");
  const gb = alias("gab");
  return Prisma.sql`NOT EXISTS (SELECT 1 FROM chat_group_members ${gm} JOIN bots ${gb} ON ${gb}.id = ${gm}."botId"
    WHERE ${gm}."groupId" = ${group}.id AND NOT ${audienceCoveredSql(sourceBotId, gb)})`;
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
 * Prisma form of audienceCoveredSql for one source bot: the bots that everyone who sees the
 * source can see. A bot the whole Space sees may only reach other such bots.
 */
export async function audienceCoveredWhere(
  prisma: Pick<PrismaClient, "bot">,
  sourceBotId: string,
): Promise<Prisma.BotWhereInput> {
  const source = await prisma.bot.findUnique({
    where: { id: sourceBotId },
    select: { access: true, userId: true, members: { select: { userId: true } } },
  });
  if (source?.access !== BOT_ACCESS_SELECTED) return { access: BOT_ACCESS_SPACE };
  return {
    AND: [source.userId, ...source.members.map((member) => member.userId)].map(botVisibleWhere),
  };
}
