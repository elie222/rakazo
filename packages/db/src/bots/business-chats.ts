import { isOwnerRole } from "../billing/billing.js";
import type { Prisma, PrismaClient } from "../database/client.js";
import { Prisma as PrismaNamespace } from "../database/client.js";

/** Starts the workspace id of every chat that came through someone's Telegram Business account. */
const BUSINESS_WORKSPACE_PREFIX = "biz:";

type Conversation = { workspaceId: string; userId: string };

/** The person a Business chat is private to; null for a shared channel. */
export function businessChatMember(conversation: Conversation | null | undefined): string | null {
  return conversation?.workspaceId.startsWith(BUSINESS_WORKSPACE_PREFIX)
    ? conversation.userId
    : null;
}

/** Business chats of anyone but this member, whatever their role in the Space; all without one. */
export function othersBusinessChatWhere(userId: string | undefined) {
  return {
    workspaceId: { startsWith: BUSINESS_WORKSPACE_PREFIX },
    userId: { not: userId },
  } satisfies Prisma.ExternalConversationWhereInput;
}

/** Keeps other members' Business chats out of a list of threads. */
export function businessVisibleWhere(userId: string | undefined) {
  return {
    externalConversation: { isNot: othersBusinessChatWhere(userId) },
  } satisfies Prisma.ThreadWhereInput;
}

/** `businessVisibleWhere` for raw SQL over `threads t`. */
export function businessVisibleSql(userId: string): Prisma.Sql {
  return PrismaNamespace.sql`NOT EXISTS (
    SELECT 1 FROM external_conversations ec
    WHERE ec.id = t."externalConversationId" AND ec."userId" <> ${userId}
      AND starts_with(ec."workspaceId", ${BUSINESS_WORKSPACE_PREFIX}))`;
}

/**
 * The Business chat a run works in, itself or as a background helper started there, and
 * the person it is private to. Kept apart from `privateMemberOfRun`, which would also open their
 * private pages and computer to a customer.
 */
export async function businessChatOfRun(
  prisma: Pick<PrismaClient, "run">,
  runId: string,
): Promise<{ threadId: string; memberUserId: string } | null> {
  const externalConversation = { select: { workspaceId: true, userId: true } };
  const row = await prisma.run.findUnique({
    where: { id: runId },
    select: {
      thread: { select: { id: true, helperBotId: true, externalConversation } },
      sourceMessage: { select: { thread: { select: { id: true, externalConversation } } } },
    },
  });
  const chat = row?.thread?.helperBotId ? row.sourceMessage?.thread : row?.thread;
  const memberUserId = businessChatMember(chat?.externalConversation);
  return chat && memberUserId ? { threadId: chat.id, memberUserId } : null;
}

/**
 * Whether anyone besides `memberUserId` can reach `bot`'s computer: another Space member when the
 * bot or its computer is Space-wide, or another Space owner or selected bot member when restricted.
 */
export async function businessComputerSharedWithOthers(
  prisma: Partial<Pick<PrismaClient, "spaceMember" | "botMember">>,
  bot: {
    id: string;
    spaceId: string;
    access?: string | null;
    computer?: { scope?: string | null } | null;
  },
  memberUserId: string,
): Promise<boolean> {
  if (typeof prisma.spaceMember?.findMany !== "function") return true;
  const others = await prisma.spaceMember.findMany({
    where: { spaceId: bot.spaceId, userId: { not: memberUserId } },
    select: { userId: true, role: true },
  });
  if (others.length === 0) return false;
  if (bot.access !== "selected" || bot.computer?.scope === "team") return true;
  if (others.some((member) => isOwnerRole(member.role))) return true;
  if (typeof prisma.botMember?.findFirst !== "function") return true;
  const otherBotMember = await prisma.botMember.findFirst({
    where: { botId: bot.id, userId: { not: memberUserId } },
    select: { userId: true },
  });
  return Boolean(otherBotMember);
}
