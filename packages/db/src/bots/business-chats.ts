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
 * The Business chat this bot's run works in, itself or as a background helper started there, and
 * the person it is private to. Kept apart from `privateMemberOfRun`, which would also open their
 * private pages and computer to a customer.
 */
export async function businessChatOfRun(
  prisma: Pick<PrismaClient, "run">,
  run: { id: string; botId: string },
): Promise<{ threadId: string; memberUserId: string } | null> {
  const externalConversation = { select: { workspaceId: true, userId: true } };
  const row = await prisma.run.findUnique({
    where: run,
    select: {
      thread: { select: { id: true, helperBotId: true, externalConversation } },
      sourceMessage: { select: { thread: { select: { id: true, externalConversation } } } },
    },
  });
  const chat = row?.thread.helperBotId ? row.sourceMessage?.thread : row?.thread;
  const memberUserId = businessChatMember(chat?.externalConversation);
  return chat && memberUserId ? { threadId: chat.id, memberUserId } : null;
}
