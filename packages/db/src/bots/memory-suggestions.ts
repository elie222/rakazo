import type { Actor } from "@rakazo/contracts";
import { isOwnerRole } from "../billing/billing.js";
import type { Prisma, PrismaClient } from "../database/client.js";
import { IsolationError } from "../database/scope.js";
import { canManageBotConversationMode } from "./member-threads.js";

type SuggestionClient = Pick<PrismaClient, "memorySuggestion" | "bot" | "spaceMember">;

type MemorySuggestionRow = {
  id: string;
  botId: string;
  proposerUserId: string;
  content: string;
  status: string;
  createdAt: Date;
};

const SUGGESTION_SELECT = {
  id: true,
  botId: true,
  proposerUserId: true,
  content: true,
  status: true,
  createdAt: true,
} as const;

/** Each push reaches every reviewer, so one private chat cannot queue more than this. */
const PENDING_SUGGESTIONS_PER_MEMBER = 10;

/**
 * Records a suggestion, or finds the member's identical one still waiting for review, or refuses
 * once the member has too many waiting. Calls for one member and bot take turns, so two at once
 * cannot both record the same learning.
 */
export async function createMemorySuggestion(
  prisma: Pick<PrismaClient, "$transaction">,
  input: {
    spaceId: string;
    botId: string;
    proposerUserId: string;
    content: string;
    sourceRunId?: string;
    sourceThreadId?: string;
  },
): Promise<
  { status: "created" | "duplicate"; suggestion: MemorySuggestionRow } | { status: "full" }
> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`
      SELECT pg_advisory_xact_lock(hashtextextended(${`memory-suggestion:${input.botId}:${input.proposerUserId}`}, 0))::text AS "lock"`;
    const pending = await tx.memorySuggestion.findMany({
      where: {
        spaceId: input.spaceId,
        botId: input.botId,
        proposerUserId: input.proposerUserId,
        status: "pending",
      },
      select: SUGGESTION_SELECT,
    });
    const same = pending.find((row) => row.content.trim() === input.content.trim());
    if (same) return { status: "duplicate" as const, suggestion: same };
    if (pending.length >= PENDING_SUGGESTIONS_PER_MEMBER) return { status: "full" as const };
    const suggestion = await tx.memorySuggestion.create({
      data: { ...input, status: "pending" },
      select: SUGGESTION_SELECT,
    });
    return { status: "created" as const, suggestion };
  });
}

/**
 * Pending suggestions the actor may see on a bot: every one for its creator or a Space owner,
 * otherwise only the actor's own.
 */
export async function listMemorySuggestions(
  prisma: SuggestionClient,
  actor: Pick<Actor, "spaceId" | "userId">,
  botId: string,
): Promise<{ canReview: boolean; suggestions: MemorySuggestionRow[] }> {
  const bot = await prisma.bot.findFirst({
    where: { id: botId, spaceId: actor.spaceId },
    select: { userId: true },
  });
  if (!bot) throw new IsolationError();
  const canReview = await canManageBotConversationMode(prisma, actor, bot);
  const suggestions = await prisma.memorySuggestion.findMany({
    where: {
      spaceId: actor.spaceId,
      botId,
      status: "pending",
      ...(canReview ? {} : { proposerUserId: actor.userId }),
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: SUGGESTION_SELECT,
  });
  return { canReview, suggestions };
}

/** A pending suggestion the actor may review, or an isolation error as if it did not exist. */
export async function reviewableMemorySuggestion(
  prisma: SuggestionClient,
  actor: Pick<Actor, "spaceId" | "userId">,
  suggestionId: string,
): Promise<MemorySuggestionRow> {
  const suggestion = await prisma.memorySuggestion.findFirst({
    where: { id: suggestionId, spaceId: actor.spaceId, status: "pending" },
    select: { ...SUGGESTION_SELECT, bot: { select: { userId: true } } },
  });
  if (!suggestion || !(await canManageBotConversationMode(prisma, actor, suggestion.bot)))
    throw new IsolationError();
  const { bot: _bot, ...row } = suggestion;
  return row;
}

/**
 * Holds a pending suggestion until the transaction ends, so a second reviewer waits and then
 * finds it settled; false when it is no longer pending.
 */
export async function lockPendingMemorySuggestion(
  tx: Prisma.TransactionClient,
  id: string,
): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM memory_suggestions WHERE id = ${id} AND status = 'pending' FOR UPDATE`;
  return rows.length > 0;
}

export async function settleMemorySuggestion(
  tx: Prisma.TransactionClient,
  actor: Pick<Actor, "spaceId" | "userId">,
  input: { id: string; status: "approved" | "rejected"; content?: string },
): Promise<void> {
  await tx.memorySuggestion.update({
    where: { id: input.id, spaceId: actor.spaceId },
    data: {
      status: input.status,
      reviewerUserId: actor.userId,
      reviewedAt: new Date(),
      ...(input.content === undefined ? {} : { content: input.content }),
    },
  });
}

/** Who reviews a bot's suggestions: its creator and the Space's owners who are still members. */
export async function memorySuggestionReviewerIds(
  prisma: Pick<PrismaClient, "spaceMember">,
  input: { spaceId: string; botCreatorId: string },
): Promise<string[]> {
  const members = await prisma.spaceMember.findMany({
    where: { spaceId: input.spaceId },
    select: { userId: true, role: true },
  });
  return members
    .filter((member) => member.userId === input.botCreatorId || isOwnerRole(member.role))
    .map((member) => member.userId);
}
