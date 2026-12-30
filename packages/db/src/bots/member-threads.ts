import type { Actor, ConversationMode } from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  ClientError,
  WAITING_ON_USER_RUN_STATUSES,
  WORKING_RUN_STATUSES,
} from "@rakazo/core";
import type { Prisma, PrismaClient } from "../database/client.js";
import { lockRows } from "../database/row-locks.js";
import { runAsSystemInTransaction } from "../database/row-security.js";
import { IsolationError } from "../database/scope.js";
import { isSpaceOwner } from "../spaces/space-members.js";
import { ChatMovedError } from "../threads/messages.js";

type ThreadClient = Pick<PrismaClient, "thread">;

export const PRIVATE_CHAT_COMPUTER_OFF = "This bot's computer is off in private chats.";

/**
 * A member's private chat works only on their own computer, never one others share: a computer on
 * someone's own machine has no private copy, so it stays off there.
 */
export class PrivateChatComputerOffError extends ClientError {
  constructor() {
    super("BAD_REQUEST", PRIVATE_CHAT_COMPUTER_OFF);
  }
}

export function conversationModeOf(bot: { conversationMode?: string | null }): ConversationMode {
  return bot.conversationMode === "private" ? "private" : "shared";
}

export function isPrivateBot(bot: { conversationMode?: string | null }): boolean {
  return conversationModeOf(bot) === "private";
}

/** A private chat is its member's alone; every other thread follows the Space's own rules. */
function canAccessThread(thread: { memberUserId?: string | null }, userId: string): boolean {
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

/** Threads, files and notes a member may see: shared ones and their own private ones. */
export function memberVisibleWhere(userId: string) {
  return {
    OR: [{ memberUserId: null }, { memberUserId: userId }],
  } satisfies Prisma.ThreadWhereInput & Prisma.ArtifactWhereInput & Prisma.ScratchpadItemWhereInput;
}

/**
 * Taught skills a member may see or a run may use: shared ones, and those this member taught on
 * their own computer while the bot is private. Back in one shared chat, a private skill waits
 * unseen. A null member (a shared or group run) sees no private skill.
 */
export function taughtSkillVisibleWhere(memberUserId: string | null): Prisma.TaughtSkillWhereInput {
  return {
    OR: [
      { memberUserId: null },
      ...(memberUserId ? [{ memberUserId, bot: { conversationMode: "private" } }] : []),
    ],
  };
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
  prisma: Pick<PrismaClient, "spaceMember">,
  actor: Pick<Actor, "spaceId" | "userId">,
  bot: { userId: string },
): Promise<boolean> {
  if (bot.userId === actor.userId) return true;
  return isSpaceOwner(prisma, actor);
}

/**
 * Checks whether `actor` can change this bot:
 * - `modeChange` / `manageAccess`: bot owner or Space owner only.
 * - `conversationMode === "private"`: bot owner or Space owner only (private-mode invariant).
 * - Otherwise: bot owner, Space owner, or an `editor` (`access = "space"` with `spaceRole = "editor"`,
 *   or `access = "selected"` with a `bot_members` row of role `"editor"`).
 * If `access === "selected"` and `actor` has no visibility at all, throws `IsolationError` (NOT_FOUND).
 */
export async function assertCanChangeBot(
  prisma: Pick<PrismaClient, "spaceMember"> & Partial<Pick<PrismaClient, "botMember">>,
  actor: Pick<Actor, "spaceId" | "userId">,
  bot: {
    id?: string;
    userId: string;
    conversationMode?: string | null;
    access?: string | null;
    spaceRole?: string | null;
  },
  {
    modeChange = false,
    manageAccess = false,
    ignorePrivateMode = false,
  }: { modeChange?: boolean; manageAccess?: boolean; ignorePrivateMode?: boolean } = {},
): Promise<void> {
  const isOwner =
    bot.userId === actor.userId ||
    (typeof prisma.spaceMember?.findUnique === "function" && (await isSpaceOwner(prisma, actor)));
  const selected = bot.access === "selected";
  let memberRole: string | null = null;
  if (selected && !isOwner) {
    if (bot.id && prisma.botMember) {
      const member = await prisma.botMember.findFirst({
        where: { botId: bot.id, spaceId: actor.spaceId, userId: actor.userId },
        select: { role: true },
      });
      if (!member) throw new IsolationError();
      memberRole = member.role;
    } else {
      throw new IsolationError();
    }
  }
  if (modeChange) {
    if (!isOwner) {
      throw new ClientError(
        "FORBIDDEN",
        "Only this bot's creator or a Space owner can change who sees its chats.",
      );
    }
    return;
  }
  if (manageAccess) {
    if (!isOwner) {
      throw new ClientError(
        "FORBIDDEN",
        isPrivateBot(bot)
          ? "Only this bot's creator or a Space owner can change this bot's settings."
          : "Only this bot's owner or a Space owner can perform this action.",
      );
    }
    return;
  }
  if (isOwner) return;
  if (!ignorePrivateMode && isPrivateBot(bot)) {
    throw new ClientError(
      "FORBIDDEN",
      "Only this bot's creator or a Space owner can change this bot's settings.",
    );
  }
  const canEdit = selected ? memberRole === "editor" : bot.spaceRole !== "user";
  if (!canEdit) {
    throw new ClientError("FORBIDDEN", "You don't have permission to edit this bot.");
  }
}

export async function lockBotForSettings(
  tx: Prisma.TransactionClient,
  actor: Pick<Actor, "spaceId">,
  botId: string,
) {
  const [bot] = await tx.$queryRaw<
    Array<{
      userId: string;
      conversationMode: string;
      access: string;
      spaceRole: string;
      computerId: string | null;
      computerSwitching: boolean;
      updatedAt: Date;
      externalChatId: string | null;
      externalChatRevision: number | null;
    }>
  >`
    SELECT "userId", "conversationMode", "access", "spaceRole", "computerId", "computerSwitching", "updatedAt",
      "externalChatId", "externalChatRevision" FROM bots
    WHERE id = ${botId} AND "spaceId" = ${actor.spaceId} FOR UPDATE`;
  if (!bot) throw new IsolationError();
  return bot;
}

/** Locks every chat a bot's deletion cascades to, members' private ones included, then the bot. */
export async function lockBotForDeletion(
  tx: Prisma.TransactionClient,
  bot: { id: string; spaceId: string },
) {
  const threads = await runAsSystemInTransaction(tx, "bot deletion chats", () =>
    tx.thread.findMany({
      where: { OR: [{ botId: bot.id }, { memberBotId: bot.id }, { helperBotId: bot.id }] },
      select: { id: true },
    }),
  );
  await lockRows(tx, { threads: threads.map((thread) => thread.id) });
  return tx.$queryRaw<Array<{ id: string; webhookSecretId: string | null }>>`
    SELECT id, "webhookSecretId" FROM bots
    WHERE id = ${bot.id} AND "spaceId" = ${bot.spaceId}
    FOR UPDATE`;
}

export async function assertCanChangeLockedBot(
  tx: Prisma.TransactionClient,
  actor: Pick<Actor, "spaceId" | "userId">,
  botId: string,
  modeChange = false,
  manageAccess = false,
) {
  const bot = await lockBotForSettings(tx, actor, botId);
  await assertCanChangeBot(tx, actor, { id: botId, ...bot }, { modeChange, manageAccess });
  return bot;
}

/** What restoring an archived bot takes: its owner or a Space owner, as `bots.restore` checks. */
export function assertCanRestoreLockedBot(
  tx: Prisma.TransactionClient,
  actor: Pick<Actor, "spaceId" | "userId">,
  botId: string,
) {
  return assertCanChangeLockedBot(tx, actor, botId, false, true);
}

/**
 * Holds the bot row and refuses a switch while a lesson is recording, since teaching needs the
 * shared computer, or while a run is going in one of its own chats: a run
 * keeps the chat it started in, so its reply never lands where a member can no longer see it.
 * Group chats stay as they are on a switch, so their runs do not count. Members' private chats
 * are hidden from the actor by row security, so the query leaves group chats out rather than
 * listing the private ones in. A run waiting on its member's answer counts only in the shared
 * chat, where the switcher can see and stop it; in a private chat it waits until that chat is
 * shown again rather than blocking the switch with nothing anyone else can clear.
 */
export async function assertBotIdleForModeSwitch(
  tx: Prisma.TransactionClient,
  botId: string,
): Promise<void> {
  const [bot] = await tx.$queryRaw<Array<{ computerSwitching: boolean }>>`
    SELECT "computerSwitching" FROM bots WHERE id = ${botId} FOR UPDATE`;
  if (bot?.computerSwitching)
    throw new ClientError(
      "CONFLICT",
      "Wait for the computer switch to finish before changing who sees this bot's chats.",
    );
  // Row security hides another member's lesson on their own computer, which the switch would delete.
  const [teaching] = await runAsSystemInTransaction(
    tx,
    "find any lesson before a mode switch",
    () =>
      tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM taught_skills WHERE "botId" = ${botId} AND status = 'recording' LIMIT 1`,
  );
  if (teaching)
    throw new ClientError("CONFLICT", "Stop teaching this bot before changing who sees its chats.");
  const [active] = await tx.$queryRaw<Array<{ working: number; waiting: number }>>`
    SELECT
      count(*) FILTER (
        WHERE r.status = ANY(${[...WORKING_RUN_STATUSES]})
          AND NOT EXISTS (
            SELECT 1 FROM threads t WHERE t.id = r."threadId" AND t."groupId" IS NOT NULL
          )
      )::int AS working,
      count(*) FILTER (
        WHERE r.status = ANY(${[...WAITING_ON_USER_RUN_STATUSES]})
          AND EXISTS (SELECT 1 FROM threads t WHERE t.id = r."threadId" AND t."botId" = ${botId})
      )::int AS waiting
    FROM runs r
    WHERE r."botId" = ${botId}
      AND r.status = ANY(${[...ACTIVE_RUN_STATUSES]})`;
  if (active?.working)
    throw new ClientError(
      "CONFLICT",
      "Wait for this bot to finish before changing who sees its chats.",
    );
  if (active?.waiting)
    throw new ClientError(
      "CONFLICT",
      "Answer or cancel this bot's pending request before changing who sees its chats.",
    );
}

/**
 * Refuses work aimed at a bot's chat that its mode now hides from everyone: the shared chat of a
 * private bot, or a member's chat of a shared one. Callers have already written or referenced the
 * thread row, and a mode switch locks every chat of its bot before it changes, so a switch either
 * waits for this work or is already visible here.
 */
export async function assertBotChatOpen(
  tx: Pick<Prisma.TransactionClient, "thread">,
  threadId: string,
): Promise<void> {
  const thread = await tx.thread.findUnique({
    where: { id: threadId },
    select: {
      bot: { select: { conversationMode: true } },
      memberBot: { select: { conversationMode: true } },
    },
  });
  if (
    (thread?.bot && isPrivateBot(thread.bot)) ||
    (thread?.memberBot && !isPrivateBot(thread.memberBot))
  )
    throw new ChatMovedError();
}
