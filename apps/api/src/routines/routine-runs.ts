import { ORPCError } from "@orpc/server";
import type { Actor, RoutineHistory, RoutineRun, RoutineRunCursor } from "@rakazo/contracts";
import { ROUTINE_HISTORY_PAGE_SIZE } from "@rakazo/contracts";
import { keysetPage, keysetTake, runFailureError } from "@rakazo/core";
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

type RunUsageRow = {
  runId: string;
  provider: string;
  model: string;
  inputTokens: number | null;
  inputComplete: boolean;
  outputTokens: number | null;
  outputComplete: boolean;
  cachedTokens: number | null;
  cachedComplete: boolean;
};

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
    take: keysetTake(limit),
  });
  const { items: runs, nextCursor } = keysetPage(rows, limit, (last) => ({
    id: last.id,
    createdAt: last.createdAt.toISOString(),
  }));
  const last = runs.at(-1);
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
    // Records from before `parentRunId` existed name only their run, and a zero cache count without
    // a total was not measured then.
    prisma.$queryRaw<RunUsageRow[]>(Prisma.sql`
      SELECT COALESCE(u."parentRunId", u."runId") AS "runId", u.provider, u.model,
        SUM(u."inputTokens")::double precision AS "inputTokens",
        BOOL_AND(u."inputTokens" IS NOT NULL) AS "inputComplete",
        SUM(u."outputTokens")::double precision AS "outputTokens",
        BOOL_AND(u."outputTokens" IS NOT NULL) AS "outputComplete",
        SUM(u."cacheReadTokens")::double precision AS "cachedTokens",
        BOOL_AND(COALESCE(u."cacheReadTokens" > 0 OR (u."cacheReadTokens" = 0 AND u."totalTokens" IS NOT NULL), false)) AS "cachedComplete"
      FROM usage_records u
      WHERE u."spaceId" = ${actor.spaceId}
        AND u."userId" = ${actor.userId}
        AND u."createdAt" >= ${last.createdAt}
        AND u."fundingSource" = 'customer'
        AND u."operationKind" NOT IN (${Prisma.join(MEDIA_OPERATION_KINDS)})
        AND COALESCE(u."parentRunId", u."runId") IN (${Prisma.join(runIds)})
      GROUP BY 1, 2, 3
      ORDER BY COUNT(*) DESC, 2, 3
    `),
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
        .filter((row) => row.runId === run.id)
        .map((row) => ({
          provider: row.provider,
          model: row.model,
          ...knownFigures({
            inputTokens: { sum: row.inputTokens, complete: row.inputComplete },
            outputTokens: { sum: row.outputTokens, complete: row.outputComplete },
            cachedTokens: { sum: row.cachedTokens, complete: row.cachedComplete },
          }),
        })),
    })),
  };
}
