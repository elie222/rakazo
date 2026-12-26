import type { Prisma, PrismaClient } from "../database/client.js";
import { activeRunSelection } from "../threads/thread-listing.js";
import { businessVisibleWhere, othersBusinessChatWhere } from "./business-chats.js";
import { ensureMemberThreads, isPrivateBot, memberVisibleWhere } from "./member-threads.js";

/** A bot's active runs as a viewer may know of them: another member's private or Business chat stays idle. */
export function viewerActiveRuns(userId: string) {
  return {
    ...activeRunSelection,
    where: {
      ...activeRunSelection.where,
      thread: { ...memberVisibleWhere(userId), ...businessVisibleWhere(userId) },
    },
  };
}

/**
 * A bot's events a member may read: on a private bot their own chat's, on a shared one all but
 * those of another member's Business chat and of background helpers started there.
 */
export function botEventsVisibleWhere(
  bot: { conversationMode?: string | null },
  userId: string,
): Prisma.EventWhereInput {
  if (isPrivateBot(bot)) return { thread: { memberUserId: userId } };
  const externalConversation = { is: othersBusinessChatWhere(userId) };
  return {
    thread: businessVisibleWhere(userId),
    NOT: {
      thread: {
        helperBotId: { not: null },
        runs: { some: { sourceMessage: { thread: { externalConversation } } } },
      },
    },
  };
}

/**
 * A private bot shows each member their own chat: its thread, unread state and runs come from
 * that chat alone, never the shared one or another member's.
 */
export function withViewerThread<
  Thread extends { id: string },
  T extends {
    conversationMode: string;
    thread: Thread | null;
    memberThreads: Thread[];
    runs: Array<{ threadId: string }>;
  },
>(bot: T): Omit<T, "memberThreads"> {
  const { memberThreads, ...rest } = bot;
  if (!isPrivateBot(bot)) return rest;
  const thread = memberThreads[0] ?? null;
  return { ...rest, thread, runs: bot.runs.filter((run) => run.threadId === thread?.id) };
}

/** Gives the viewer a chat with each private bot in these Spaces before the roster reads them. */
async function ensureViewerMemberThreads(
  prisma: PrismaClient,
  where: Prisma.BotWhereInput,
  userId: string,
) {
  const bots = await prisma.bot.findMany({
    where: { ...where, conversationMode: "private" },
    select: { id: true, spaceId: true, conversationMode: true },
  });
  const bySpace = new Map<string, string[]>();
  for (const bot of bots.filter(isPrivateBot))
    bySpace.set(bot.spaceId, [...(bySpace.get(bot.spaceId) ?? []), bot.id]);
  for (const [spaceId, botIds] of bySpace) {
    await ensureMemberThreads(prisma, { spaceId, userId, botIds });
  }
}

/**
 * Reads bots after giving the viewer their private chats, and once more when a bot switched to
 * private between the two, so the list always has a chat for every bot.
 */
export async function readWithViewerThreads<
  Row extends { conversationMode?: string | null; memberThreads: unknown[] },
>(
  prisma: PrismaClient,
  where: Prisma.BotWhereInput,
  userId: string,
  read: () => Promise<Row[]>,
  firstRows?: Row[],
): Promise<Row[]> {
  const rows = firstRows ?? (await read());
  if (!rows.some((row) => isPrivateBot(row) && row.memberThreads.length === 0)) return rows;
  await ensureViewerMemberThreads(prisma, where, userId);
  return read();
}
