import type { Actor, ConversationMode } from "@rakazo/contracts";
import { isOwnerRole } from "../billing/billing.js";
import type { Prisma, PrismaClient } from "../database/client.js";
import { IsolationError } from "../database/scope.js";

type ThreadClient = Pick<PrismaClient, "thread">;

export const PRIVATE_CHAT_COMPUTER_OFF = "The bot's shared computer is off in private chats.";

export function conversationModeOf(bot: { conversationMode?: string | null }): ConversationMode {
  return bot.conversationMode === "private" ? "private" : "shared";
}

export function isPrivateBot(bot: { conversationMode?: string | null }): boolean {
  return conversationModeOf(bot) === "private";
}

/** A private chat is its member's alone; every other thread follows the Space's own rules. */
export function canAccessThread(thread: { memberUserId?: string | null }, userId: string): boolean {
  return thread.memberUserId == null || thread.memberUserId === userId;
}

/** Refuses a thread id that names another member's private chat, as if it did not exist. */
export async function assertThreadVisible(
  prisma: Pick<PrismaClient, "thread">,
  actor: Pick<Actor, "spaceId" | "userId">,
  threadId: string,
): Promise<void> {
  const thread = await prisma.thread.findFirst({
    where: { id: threadId, spaceId: actor.spaceId },
    select: { memberUserId: true },
  });
  if (thread && !canAccessThread(thread, actor.userId)) throw new IsolationError();
}

/** Rows (files, notes) a member may see: shared ones and their own private ones. */
export function memberVisibleWhere(userId: string) {
  return { OR: [{ memberUserId: null }, { memberUserId: userId }] };
}

/** Threads a member may read: shared ones and their own private chats. */
export function threadVisibleWhere(userId: string) {
  return {
    OR: [{ memberUserId: null }, { memberUserId: userId }],
  } satisfies Prisma.ThreadWhereInput;
}

/**
 * Creates each member chat that does not exist yet. The insert skips conflicts, so two requests
 * racing for the same member settle on one row.
 */
export async function ensureMemberThreads(
  prisma: ThreadClient,
  input: { spaceId: string; userId: string; botIds: string[] },
): Promise<Map<string, string>> {
  if (input.botIds.length === 0) return new Map();
  const where = { memberBotId: { in: input.botIds }, memberUserId: input.userId };
  const select = { id: true, memberBotId: true } as const;
  const existing = await prisma.thread.findMany({ where, select });
  const missing = input.botIds.filter((id) => !existing.some((row) => row.memberBotId === id));
  if (missing.length === 0) return threadsByBot(existing);
  await prisma.thread.createMany({
    data: missing.map((botId) => ({
      spaceId: input.spaceId,
      memberBotId: botId,
      memberUserId: input.userId,
      userId: input.userId,
    })),
    skipDuplicates: true,
  });
  return threadsByBot(await prisma.thread.findMany({ where, select }));
}

export async function ensureMemberThread(
  prisma: ThreadClient,
  input: { spaceId: string; userId: string; botId: string },
): Promise<string> {
  const threads = await ensureMemberThreads(prisma, {
    spaceId: input.spaceId,
    userId: input.userId,
    botIds: [input.botId],
  });
  const id = threads.get(input.botId);
  if (!id) throw new Error("Member chat was not created");
  return id;
}

function threadsByBot(rows: Array<{ id: string; memberBotId: string | null }>) {
  return new Map(
    rows.flatMap((row) => (row.memberBotId ? [[row.memberBotId, row.id] as const] : [])),
  );
}

/**
 * The member a run's chat is private to: its own thread's, or for a background helper the chat
 * that started it. Null for shared, group and outside conversations.
 */
export async function privateMemberOfRun(
  prisma: Pick<PrismaClient, "message">,
  run: { sourceMessageId: string | null },
  thread: { memberUserId: string | null; helperBotId: string | null },
): Promise<string | null> {
  if (thread.memberUserId) return thread.memberUserId;
  if (!thread.helperBotId || !run.sourceMessageId) return null;
  const source = await prisma.message.findUnique({
    where: { id: run.sourceMessageId },
    select: { thread: { select: { memberUserId: true } } },
  });
  return source?.thread.memberUserId ?? null;
}

/**
 * Routines a viewer may see and change on a bot. A routine made in a private chat is that
 * member's alone, whatever mode the bot is in later. On a private bot, a routine from before is
 * its creator's, and a group's stays with the group. A null viewer (a shared or group run) sees
 * no private routine.
 */
export function routineVisibleWhere(
  viewerUserId: string | null,
  botPrivate: boolean,
): Prisma.RoutineWhereInput {
  const own = viewerUserId ? [{ memberUserId: viewerUserId }] : [];
  if (!botPrivate) return { OR: [{ memberUserId: null }, ...own] };
  return {
    OR: [
      ...own,
      ...(viewerUserId ? [{ memberUserId: null, userId: viewerUserId }] : []),
      { memberUserId: null, thread: { groupId: { not: null } } },
    ],
  };
}

/**
 * routineVisibleWhere for a member across bots in either mode, through each routine's bot:
 * what every routine list, history and change by a person goes through.
 */
export function routineActorVisibleWhere(userId: string): Prisma.RoutineWhereInput {
  return {
    OR: [
      { memberUserId: userId },
      { memberUserId: null, bot: { conversationMode: "shared" } },
      { memberUserId: null, userId },
      { memberUserId: null, thread: { groupId: { not: null } } },
    ],
  };
}

/** Who may switch a bot between one shared chat and private chats: its creator or a Space owner. */
export async function canManageBotConversationMode(
  prisma: Pick<PrismaClient, "space" | "member">,
  actor: Pick<Actor, "spaceId" | "userId">,
  bot: { userId: string },
): Promise<boolean> {
  if (bot.userId === actor.userId) return true;
  return isSpaceOwner(prisma, actor);
}

export async function isSpaceOwner(
  prisma: Pick<PrismaClient, "space" | "member">,
  actor: Pick<Actor, "spaceId" | "userId">,
): Promise<boolean> {
  const space = await prisma.space.findUnique({
    where: { id: actor.spaceId },
    select: { organizationId: true },
  });
  if (!space) return false;
  const member = await prisma.member.findUnique({
    where: {
      organizationId_userId: { organizationId: space.organizationId, userId: actor.userId },
    },
    select: { role: true },
  });
  return member ? isOwnerRole(member.role) : false;
}
