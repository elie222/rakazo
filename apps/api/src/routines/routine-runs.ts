import { ORPCError } from "@orpc/server";
import type { Actor, RoutineHistory, RoutineRun, RoutineRunCursor } from "@rakazo/contracts";
import { ROUTINE_HISTORY_PAGE_SIZE } from "@rakazo/contracts";
import { runFailureError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  knownFigures,
  MEDIA_OPERATION_KINDS,
  memberVisibleWhere,
  Prisma,
  routineActorVisibleWhere,
  safeIsSpaceOwner,
  visibleBotWhere,
} from "@rakazo/db";

export async function listRoutineRuns(
  prisma: PrismaClient,
  actor: Actor,
  routineId: string,
  before?: RoutineRunCursor,
  limit = ROUTINE_HISTORY_PAGE_SIZE,
): Promise<RoutineHistory> {
  const spaceOwner = await safeIsSpaceOwner(prisma, actor);
  const routine = await prisma.routine.findFirst({
    where: {
      id: routineId,
      spaceId: actor.spaceId,
      bot: { archivedAt: null, AND: [visibleBotWhere(actor.userId, spaceOwner)] },
      AND: [routineActorVisibleWhere(actor.userId)],
    },
    select: { botId: true },
  });
  if (!routine) throw new ORPCError("NOT_FOUND");

  const rows = await prisma.run.findMany({
    where: {
      routineId,
      botId: routine.botId,
      spaceId: actor.spaceId,
      // A routine kept across a switch back to shared ran in its owner's private chat meanwhile.
      thread: memberVisibleWhere(actor.userId),
      ...(before
        ? {
            OR: [
              { createdAt: { lt: new Date(before.createdAt) } },
              { createdAt: new Date(before.createdAt), id: { lt: before.id } },
            ],
          }
        : {}),
    },
    select: {
      id: true,
      botId: true,
      threadId: true,
      thread: { select: { groupId: true } },
      status: true,
      error: true,
      lateSince: true,
      createdAt: true,
      startedAt: true,
      completedAt: true,
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit + 1,
  });
  const runs = rows.slice(0, limit);
  const last = runs.at(-1);
  const nextCursor =
    rows.length > limit && last ? { id: last.id, createdAt: last.createdAt.toISOString() } : null;
  if (!last) return { nextCursor, runs: [] };
  const runIds = runs.map((run) => run.id);
  const [messages, usage] = await Promise.all([
    // Routine runs can finish silently. A chat link opens the first message a run posted.
    prisma.$queryRaw<Array<{ id: string; runId: string; threadId: string }>>(Prisma.sql`
        SELECT DISTINCT ON (m."runId") m.id, m."runId", m."threadId"
        FROM messages m
        INNER JOIN runs r ON r.id = m."runId" AND r."threadId" = m."threadId"
        INNER JOIN threads t ON t.id = m."threadId"
        WHERE r.id IN (${Prisma.join(runIds)})
          AND r."spaceId" = ${actor.spaceId}
          AND t."spaceId" = ${actor.spaceId}
          AND m.role = 'bot'
        ORDER BY m."runId", m.seq
      `),
    // The space, member and date bounds let the usage index answer this alone.
    prisma.usageRecord.groupBy({
      by: ["parentRunId", "provider", "model"],
      where: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        createdAt: { gte: last.createdAt },
        fundingSource: "customer",
        operationKind: { notIn: MEDIA_OPERATION_KINDS },
        parentRunId: { in: runIds },
      },
      _sum: { inputTokens: true, outputTokens: true, cacheReadTokens: true },
      _count: { _all: true, inputTokens: true, outputTokens: true, cacheReadTokens: true },
      orderBy: [{ _count: { provider: "desc" } }, { model: "asc" }],
    }),
  ]);
  const replyByRun = new Map(messages.map((message) => [message.runId, message.id]));
  return {
    nextCursor,
    runs: runs.map((run) => ({
      id: run.id,
      botId: run.botId,
      groupId: run.thread.groupId,
      status: run.status as RoutineRun["status"],
      error: runFailureError({ type: `run.${run.status}`, payload: { error: run.error } }),
      createdAt: run.createdAt.toISOString(),
      startedAt: run.startedAt?.toISOString() ?? null,
      lateSince: run.lateSince?.toISOString() ?? null,
      completedAt: run.completedAt?.toISOString() ?? null,
      messageId: replyByRun.get(run.id) ?? null,
      usage: usage
        .filter((row) => row.parentRunId === run.id)
        .map(({ provider, model, _sum, _count }) => {
          const figure = (key: keyof typeof _sum) => ({
            sum: _sum[key],
            complete: _count[key] === _count._all,
          });
          return {
            provider,
            model,
            ...knownFigures({
              inputTokens: figure("inputTokens"),
              outputTokens: figure("outputTokens"),
              cachedTokens: figure("cacheReadTokens"),
            }),
          };
        }),
    })),
  };
}
