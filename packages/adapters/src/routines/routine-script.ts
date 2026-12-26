import { createHash } from "node:crypto";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import type { RoutineHistory } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  MEDIA_OPERATION_KINDS,
  Prisma,
  parseCodeModeActivity,
  RoutineScriptInfo,
  SCRIPT_RETENTION_MS,
} from "@rakazo/db";
import { z } from "zod";
import type { RunContext } from "../runs/assembly/run-context.js";
import { codeModeRuntime } from "../runtime/pi/tools/code-mode/code-mode.js";
import { routineTimerNonce, routineTimerScheduledFor } from "./routine-coalescing.js";
import type { ScriptStore } from "./script-source.js";
import { savedSecrets, scriptSource, secretFinder } from "./script-source.js";

const savedScript = z.strictObject({
  key: z.string(),
  code: z.string().min(1).max(16000),
  connectorTools: z.record(z.string(), z.string()).optional(),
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
  store: ScriptStore,
  owner: { spaceId: string; userId: string },
  { id: routineId, botId }: { id: string; botId: string },
): Promise<RoutineHistory["script"]> {
  if (!codeModeRuntime(botId)) return;
  const { spaceId, userId } = owner;
  const scope = {
    routineId,
    botId,
    spaceId,
    userId,
    trigger: "routine",
    clientNonce: { startsWith: routineTimerNonce(routineId, "") },
  };
  const runs = await prisma.run.findMany({
    where: {
      ...scope,
      routine: { userId, spaceId },
      status: { notIn: [...ACTIVE_RUN_STATUSES] },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: RECENT_RUNS,
    select: {
      id: true,
      threadId: true,
      status: true,
      createdAt: true,
      startedAt: true,
      task: { select: { routineScriptInfo: true } },
    },
  });
  const [latest] = runs;
  if (latest?.status !== "completed") return;
  const current = await prisma.run.findFirst({
    where: {
      ...scope,
      id: latest.id,
      routine: { userId, spaceId, OR: [{ threadId: null }, { thread: { groupId: null } }] },
      // The chat the routine runs in now: the bot's shared one, or its owner's own.
      thread: {
        spaceId,
        groupId: null,
        OR: [
          { botId, bot: { conversationMode: { not: "private" } } },
          { memberBotId: botId, memberUserId: userId, memberBot: { conversationMode: "private" } },
        ],
      },
    },
    select: {
      routine: { select: { prompt: true } },
      thread: { select: { historyCompactionGeneration: true } },
      task: { select: { prompt: true, routinePromptLength: true, routineScript: true } },
    },
  });
  if (
    !current?.task.routineScript ||
    current.task.prompt.slice(0, current.task.routinePromptLength ?? undefined) !==
      current.routine?.prompt
  )
    return;
  const saved = parseSavedScript(current.task.routineScript);
  const info = RoutineScriptInfo.safeParse(latest.task.routineScriptInfo).data;
  if (!saved || (info?.generation ?? 0) !== current.thread.historyCompactionGeneration) return;
  let replay = info?.replay;
  if (!info && latest.createdAt.getTime() >= Date.now() - SCRIPT_RETENTION_MS) {
    const legacy = await prisma.task.findFirst({
      where: { spaceId, userId, threadId: latest.threadId, runs: { some: { id: latest.id } } },
      select: { codeModeActivity: true },
    });
    replay = parseCodeModeActivity(legacy?.codeModeActivity ?? null).some(
      (entry) => entry.runId === latest.id && entry.replay && entry.source === saved.code,
    );
  }
  const reply =
    replay &&
    (await prisma.message.findFirst({
      where: { threadId: latest.threadId, runId: latest.id, role: "bot" },
      select: { id: true },
    }));
  const writtenBy = info?.writtenBy;
  const replays = writtenBy
    ? runs.flatMap((run) => {
        const record = RoutineScriptInfo.safeParse(run.task.routineScriptInfo).data;
        return run.threadId === latest.threadId &&
          run.status === "completed" &&
          run.id !== writtenBy &&
          record?.replay &&
          record.writtenBy === writtenBy
          ? [{ id: run.id, quiet: record.quiet }]
          : [];
      })
    : [];
  const writer = replays.length
    ? await prisma.run.findFirst({
        where: { ...scope, id: writtenBy, threadId: latest.threadId, status: "completed" },
        select: { id: true, createdAt: true },
      })
    : null;
  const usage = writer
    ? await prisma.$queryRaw<Array<{ id: string; total: number | null }>>`
    SELECT COALESCE("parentRunId", "runId") AS id,
      CASE WHEN COUNT(*) = COUNT("totalTokens") THEN SUM("totalTokens")::float8 END AS total
    FROM usage_records
    WHERE "spaceId" = ${spaceId} AND "userId" = ${userId} AND "fundingSource" = 'customer'
      AND "createdAt" >= ${writer.createdAt} AND "operationKind" NOT IN (${Prisma.join(MEDIA_OPERATION_KINDS)})
      AND COALESCE("parentRunId", "runId") IN (${Prisma.join([writer, ...replays].map((run) => run.id))})
    GROUP BY 1`
    : [];
  const totals = new Map(usage.map(({ id, total }) => [id, total]));
  const measured = replays.flatMap(({ id, quiet }) => {
    const total = totals.has(id) ? totals.get(id) : quiet ? 0 : null;
    return total == null ? [] : [total];
  });
  const writing = writer && totals.get(writer.id);
  return {
    code: await scriptSource(() => savedSecrets(prisma, store, owner))(saved.code),
    replay: replay
      ? { at: (latest.startedAt ?? latest.createdAt).toISOString(), replied: Boolean(reply) }
      : undefined,
    tokens:
      writing && measured.length
        ? { writing, replaying: Math.round(measured.reduce((a, b) => a + b, 0) / measured.length) }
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
    select: { status: true, task: { select: { routineScript: true, routineScriptInfo: true } } },
  });
  const raw = previous?.status === "completed" && previous.task.routineScript;
  let code: string | undefined;
  let writtenBy: string | undefined;
  let connectorTools: Record<string, string> | undefined;
  if (raw) {
    const saved = parseSavedScript(raw);
    if (saved?.key === key && !secretFinder(ctx.secrets)(saved)) {
      ({ code, connectorTools } = saved);
      writtenBy = RoutineScriptInfo.safeParse(previous.task.routineScriptInfo).data?.writtenBy;
    }
  }
  return {
    code,
    connectorTools,
    save(source, usedConnectorTools, replay) {
      const script = { key, code: source, connectorTools: usedConnectorTools };
      if (secretFinder(ctx.secrets)(script)) return;
      ctx.state.routineScript = {
        source: JSON.stringify(script),
        info: {
          generation: ctx.thread.historyCompactionGeneration,
          writtenBy: replay ? writtenBy : run.id,
          replay: Boolean(replay),
          quiet: replay === "quiet",
        },
      };
    },
  };
}
