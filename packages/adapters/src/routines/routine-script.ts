import { createHash } from "node:crypto";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import type { RoutineHistory } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES, containsSecret, looksLikeCredential } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { MEDIA_OPERATION_KINDS, Prisma } from "@rakazo/db";
import { z } from "zod";
import type { RunContext } from "../runs/assembly/run-context.js";
import { codeModeRuntime } from "../runtime/pi/tools/code-mode/code-mode.js";
import { routineTimerNonce, routineTimerScheduledFor } from "./routine-coalescing.js";

const savedScript = z.strictObject({
  key: z.string(),
  code: z.string().min(1).max(16000),
  connectorTools: z.record(z.string(), z.string()).optional(),
  /** The run that wrote the code; replays carry it on. Absent from entries saved before it existed. */
  writtenBy: z.string().optional(),
});

function parseSavedScript(raw: string) {
  try {
    return savedScript.safeParse(JSON.parse(raw)).data;
  } catch {
    // An unreadable entry is a cache miss.
  }
}

/** The script the routine's latest finished tick saved and what replaying it costs, for its owner. */
export async function readRoutineScript(
  prisma: PrismaClient,
  { spaceId, userId }: { spaceId: string; userId: string },
  routineId: string,
): Promise<RoutineHistory["script"]> {
  const timerNonce = routineTimerNonce(routineId, "");
  const latest = await prisma.run.findFirst({
    where: {
      routineId,
      routine: { userId },
      spaceId,
      userId,
      trigger: "routine",
      clientNonce: { startsWith: timerNonce },
      // A tick in progress has not replaced the script yet.
      status: { notIn: [...ACTIVE_RUN_STATUSES] },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: {
      id: true,
      status: true,
      createdAt: true,
      startedAt: true,
      routineScript: true,
      thread: { select: { groupId: true } },
    },
  });
  if (latest?.status !== "completed" || latest.thread.groupId || !latest.routineScript) return;
  const saved = parseSavedScript(latest.routineScript);
  if (!saved) return;
  const code = looksLikeCredential(saved.code) ? null : saved.code;
  const { writtenBy } = saved;
  if (!writtenBy || writtenBy === latest.id) return { code };

  // A tick that does not replay the script ends it, so every tick of this chat since replayed it.
  const averages = await prisma.$queryRaw<Array<{ writing: boolean; tokens: number | null }>>`
    SELECT run.id = ${writtenBy} AS writing, ROUND(AVG(run.tokens))::float8 AS tokens
    FROM (
      SELECT r.id,
        -- A quiet replay calls no model; a call without a count leaves its run unknown.
        CASE WHEN COUNT(u."spaceId") = COUNT(u."totalTokens")
          THEN COALESCE(SUM(u."totalTokens"), 0) END AS tokens
      FROM runs w
      JOIN runs r ON r."routineId" = w."routineId" AND r."threadId" = w."threadId"
        AND r."createdAt" BETWEEN w."createdAt" AND ${latest.createdAt}::timestamp(3)
        AND starts_with(r."clientNonce", ${timerNonce})
      LEFT JOIN usage_records u ON COALESCE(u."parentRunId", u."runId") = r.id
        AND u."spaceId" = ${spaceId} AND u."userId" = ${userId} AND u."createdAt" >= w."createdAt"
        AND u."fundingSource" = 'customer'
        AND u."operationKind" NOT IN (${Prisma.join(MEDIA_OPERATION_KINDS)})
      WHERE w.id = ${writtenBy} AND w."routineId" = ${routineId}
      GROUP BY r.id
    ) run
    GROUP BY 1`;
  const writing = averages.find((row) => row.writing)?.tokens;
  const replaying = averages.find((row) => !row.writing)?.tokens;
  return {
    code,
    replayedAt: (latest.startedAt ?? latest.createdAt).toISOString(),
    tokens: writing && replaying != null ? { writing, replaying } : undefined,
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
    select: { status: true, routineScript: true },
  });
  const raw = previous?.status === "completed" && previous.routineScript;
  let code: string | undefined;
  let writtenBy: string | undefined;
  let connectorTools: Record<string, string> | undefined;
  if (raw) {
    const saved = parseSavedScript(raw);
    if (saved?.key === key && !containsSecret(saved.code, ctx.secrets)) {
      ({ code, connectorTools, writtenBy } = saved);
    }
  }
  return {
    code,
    connectorTools,
    save(source, usedConnectorTools) {
      if (!containsSecret(source, ctx.secrets)) {
        ctx.state.routineScript = JSON.stringify({
          key,
          code: source,
          connectorTools: usedConnectorTools,
          writtenBy: source === code ? writtenBy : run.id,
        });
      }
    },
  };
}
