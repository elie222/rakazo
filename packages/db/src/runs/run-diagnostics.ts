import { BUILTIN_TOOL_NAMES, RunStatus } from "@rakazo/contracts";
import {
  formatCompactDuration,
  keysetPage,
  keysetTake,
  normalizeRunError,
  PERSON_RUN_TRIGGERS,
  POPULAR_MODEL_PROVIDER_IDS,
} from "@rakazo/core";
import { z } from "zod";
import type { PrismaClient } from "../database/client.js";
import { readJsonColumn } from "../database/json-column.js";
import { runTimingFields, runTimingSelect } from "./run-timing.js";

const toolCompletion = z.object({
  name: z.string(),
  durationMs: z.number().int().nonnegative(),
  outcome: z.enum(["succeeded", "error", "paused"]),
});
const builtins = new Set<string>(BUILTIN_TOOL_NAMES);
const limit = 200;

// A public support attachment. Never include provider text, custom names, arguments or results.
export async function readRunDiagnostics(
  prisma: PrismaClient,
  scope: { userId: string; spaceId: string; threadId: string },
  options: { messageId?: string; before?: Date } = {},
) {
  const { userId, spaceId, threadId } = scope;
  const message = options.messageId
    ? await prisma.message.findFirst({
        where: { id: options.messageId, threadId },
        select: {
          runId: true,
          steeringMessages: { where: { userId }, select: { runId: true } },
        },
      })
    : null;
  if (options.messageId && !message) return null;
  // A held message points at the busy run. Its steering rows identify the answering
  // runs until completion, when only the continuation's source message link remains.
  const linkedRuns = message?.steeringMessages.length
    ? message.steeringMessages.flatMap((row) => (row.runId ? [row.runId] : []))
    : message?.runId
      ? [message.runId]
      : [];
  const run = await prisma.run.findFirst({
    where: {
      userId,
      spaceId,
      threadId,
      sourceMessageId: { not: null },
      trigger: { in: [...PERSON_RUN_TRIGGERS] },
      ...(options.before && { createdAt: { lt: options.before } }),
      ...(options.messageId && {
        OR: [{ sourceMessageId: options.messageId }, { id: { in: linkedRuns } }],
      }),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: {
      id: true,
      status: true,
      ...runTimingSelect,
      modelProvider: true,
      error: true,
      _count: { select: { attempts: true } },
    },
  });
  if (!run) return null;
  const [events, usage] = await Promise.all([
    prisma.event.findMany({
      where: { spaceId, threadId, runId: run.id, type: "agent.tool.completed" },
      select: { id: true, payload: true },
      orderBy: { seq: "desc" },
      take: keysetTake(limit),
    }),
    prisma.usageRecord.aggregate({
      where: { spaceId, userId, runId: run.id, createdAt: { gte: run.createdAt } },
      _sum: { totalTokens: true },
    }),
  ]);
  const timing = runTimingFields(run);
  const lines = [
    `Rakazo · ${run.createdAt.toISOString()}`,
    `Status: ${RunStatus.safeParse(run.status).data ?? "unknown"} · Attempts: ${run._count.attempts}`,
  ];
  const provider = POPULAR_MODEL_PROVIDER_IDS.find((id) => id === run.modelProvider);
  if (provider) lines.push(`Provider: ${provider}`);
  if (run.error) {
    const { kind, status } = normalizeRunError(run.error);
    lines.push(`Error: ${kind ?? "unclassified"}${status ? ` (HTTP ${status})` : ""}`);
  }
  for (const [key, label] of [
    ["run.first_response_ms", "First response"],
    ["run.total_ms", "Total"],
    ["run.pre_run_wait_ms", "Before run creation"],
    ["run.queue_wait_ms", "Waiting to start"],
    ["run.execution_wall_ms", "Execution (including waits)"],
  ] as const) {
    const value = timing[key];
    if (key === "run.pre_run_wait_ms" && !value) continue;
    if (typeof value === "number") lines.push(`${label}: ${formatCompactDuration(value)}`);
  }
  if (run.firstResponseAt && run.startedAt && run.startedAt <= run.firstResponseAt) {
    lines.push(
      `Start to first response: ${formatCompactDuration(run.firstResponseAt.getTime() - run.startedAt.getTime())}`,
    );
  }
  if (usage._sum.totalTokens !== null) lines.push(`Tokens: ${usage._sum.totalTokens}`);
  const { items: sampledEvents, hasMore } = keysetPage(events, limit);
  const calls = sampledEvents.flatMap(({ id, payload }) => {
    const call = readJsonColumn(
      toolCompletion.nullable(),
      payload,
      { table: "events", column: "payload", id },
      { fallback: null },
    );
    return call ? [call] : [];
  });
  if (calls.length) {
    lines.push(
      `Tool calls${hasMore ? " (latest sample)" : ""}: ${calls.length} · Errors: ${calls.filter((c) => c.outcome === "error").length}`,
    );
    lines.push("Longest calls (may overlap):");
    for (const call of calls.sort((a, b) => b.durationMs - a.durationMs).slice(0, 3)) {
      lines.push(
        `${builtins.has(call.name) ? call.name : "other"} · ${formatCompactDuration(call.durationMs)} · ${call.outcome}`,
      );
    }
  }
  return lines.join("\n");
}
