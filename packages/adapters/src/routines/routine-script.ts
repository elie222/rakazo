import { createHash } from "node:crypto";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import type { RoutineHistory } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES, containsSecret, looksLikeCredential } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { MEDIA_OPERATION_KINDS } from "@rakazo/db";
import { z } from "zod";
import type { RunContext } from "../runs/assembly/run-context.js";
import { codeModeRuntime } from "../runtime/pi/tools/code-mode/code-mode.js";
import { routineTimerNonce, routineTimerScheduledFor } from "./routine-coalescing.js";

const savedScript = z.strictObject({
  key: z.string(),
  code: z.string().min(1).max(16000),
  // The run that wrote this script; absent on scripts saved before it was recorded.
  writtenBy: z.string().optional(),
});

function parseSavedScript(raw: string) {
  try {
    return savedScript.safeParse(JSON.parse(raw)).data;
  } catch {
    // An unreadable entry is a cache miss.
    return undefined;
  }
}

const RECENT_RUNS = 20;

/** The script of the routine's latest scheduled run and its token comparison, for its owner. */
export async function readRoutineScript(
  prisma: PrismaClient,
  { spaceId, userId }: { spaceId: string; userId: string },
  { id: routineId, botId }: { id: string; botId: string },
): Promise<RoutineHistory["script"]> {
  if (!codeModeRuntime(botId)) return;
  const runs = await prisma.run.findMany({
    where: {
      routineId,
      botId,
      spaceId,
      userId,
      thread: { userId, groupId: null },
      trigger: "routine",
      clientNonce: { startsWith: routineTimerNonce(routineId, "") },
      // A run in progress has not replaced the script yet.
      status: { notIn: [...ACTIVE_RUN_STATUSES] },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: RECENT_RUNS,
    select: {
      id: true,
      status: true,
      createdAt: true,
      startedAt: true,
      task: { select: { routineScript: true } },
    },
  });
  const scripts = runs.map(({ status, task }) =>
    status === "completed" && task.routineScript ? parseSavedScript(task.routineScript) : undefined,
  );
  const [latest] = scripts;
  const [latestRun] = runs;
  if (!latest || !latestRun) return;
  const { writtenBy } = latest;
  const replays = writtenBy
    ? runs.filter((run, i) => run.id !== writtenBy && scripts[i]?.writtenBy === writtenBy)
    : [];
  // The writing run can be far older than the recent ones. Its start bounds the usage read.
  const writer = replays.length
    ? await prisma.run.findFirst({
        where: { id: writtenBy, routineId, spaceId, userId },
        select: { id: true, createdAt: true },
      })
    : null;
  const usage = writer
    ? await prisma.usageRecord.groupBy({
        by: ["parentRunId"],
        where: {
          spaceId,
          userId,
          createdAt: { gte: writer.createdAt },
          parentRunId: { in: [writer, ...replays].map((run) => run.id) },
          operationKind: { notIn: MEDIA_OPERATION_KINDS },
        },
        _sum: { totalTokens: true },
        _count: { _all: true, totalTokens: true },
      })
    : [];
  // Null marks a run with any unmeasured call.
  const totals = new Map(
    usage.map((row) => [
      row.parentRunId,
      row._count.totalTokens === row._count._all ? row._sum.totalTokens : null,
    ]),
  );
  // A replay can finish without any model call.
  const measured = replays.flatMap((run) => {
    const total = totals.has(run.id) ? totals.get(run.id) : 0;
    return total == null ? [] : [total];
  });
  const writing = writer && totals.get(writer.id);
  return {
    code: looksLikeCredential(latest.code) ? null : latest.code,
    replayedAt:
      replays[0] === latestRun
        ? (latestRun.startedAt ?? latestRun.createdAt).toISOString()
        : undefined,
    tokens:
      writing && measured.length
        ? {
            writing,
            replaying: Math.round(
              measured.reduce((sum, total) => sum + total, 0) / measured.length,
            ),
          }
        : undefined,
  };
}

export async function prepareRoutineScript(
  ctx: RunContext,
  request: AgentRunRequest,
  basePrompt: string,
): Promise<AgentRunRequest["routineScript"]> {
  const { run, fence } = ctx;
  const { routineId, userId, spaceId, threadId, botId } = run;
  if (
    run.trigger !== "routine" ||
    !routineId ||
    !routineTimerScheduledFor(routineId, run.clientNonce) ||
    fence !== 1 ||
    request.turnCheckpoint ||
    request.resumeFromCheckpoint ||
    ctx.source.messagingChannelRun ||
    !codeModeRuntime(botId)
  )
    return;

  const scope = { routineId, userId, spaceId, threadId, botId };
  const key = createHash("sha256")
    .update(
      JSON.stringify([
        1,
        scope,
        // Clearing history keeps the thread ID but retires scripts from that conversation.
        ctx.thread.historyCompactionGeneration,
        basePrompt,
        ctx.bot.instructions,
        request.model.provider,
        request.model.id,
        request.model.connectionId,
        request.tools,
      ]),
    )
    .digest("hex");
  // Never reach past a failed tick or one that stopped producing a reusable script.
  const previous = await ctx.deps.prisma.run.findFirst({
    where: {
      ...scope,
      trigger: "routine",
      clientNonce: { startsWith: routineTimerNonce(routineId, "") },
      createdAt: { lt: run.createdAt },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { status: true, task: { select: { routineScript: true } } },
  });
  const raw = previous?.status === "completed" && previous.task.routineScript;
  let code: string | undefined;
  let writtenBy: string | undefined;
  if (raw) {
    const saved = parseSavedScript(raw);
    if (saved?.key === key && !containsSecret(saved.code, ctx.secrets))
      ({ code, writtenBy } = saved);
  }
  return {
    code,
    save(source) {
      if (containsSecret(source, ctx.secrets)) return;
      // A replay keeps its writer; any other save is a new script, even with the same text.
      const writer = source === code ? writtenBy : run.id;
      ctx.state.routineScript = JSON.stringify({ key, code: source, writtenBy: writer });
    },
  };
}
