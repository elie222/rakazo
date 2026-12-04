import type { UsageBreakdown } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { readRoutineRunHealth, readUsageBreakdown } from "@rakazo/db";
import type { FleetRun } from "../tools/fleet-tools.js";
import { resolveBot } from "../tools/fleet-tools.js";
import type { readUsageArgs } from "./read-usage.tool-definition.js";

const TOP = 5;
const DAY_MS = 86_400_000;

type Args = ReturnType<typeof readUsageArgs.parse>;
type Costed = { costUsd: number | null };

/** Largest known cost first; an unknown cost is never ranked as if it were zero. */
const byCost = (a: Costed, b: Costed) =>
  a.costUsd === b.costUsd
    ? 0
    : a.costUsd === null
      ? 1
      : b.costUsd === null
        ? -1
        : b.costUsd - a.costUsd;

/**
 * What the member running this bot used, and how their routines ran, read only through the shared
 * usage breakdown and routine history. It writes nothing.
 */
export async function readUsage(prisma: PrismaClient, run: FleetRun, args: Args) {
  let bot = { id: run.botId };
  if (args.bot_id && args.bot_id !== run.botId) {
    const target = await resolveBot(prisma, run, { bot_id: args.bot_id });
    if ("error" in target) return { error: target.error };
    bot = { id: target.id };
  }
  const usage = await readUsageBreakdown(
    prisma,
    { userId: run.userId },
    { spaceId: run.spaceId, botId: bot.id, range: "30d" },
    { days: args.days },
  );
  const health = await readRoutineRunHealth(
    prisma,
    { userId: run.userId, spaceId: run.spaceId, botId: bot.id },
    new Date(Date.now() - args.days * DAY_MS),
  );
  return usageView(args.days, bot.id, usage, health);
}

export function usageView(
  days: number,
  botId: string,
  usage: UsageBreakdown,
  health: Awaited<ReturnType<typeof readRoutineRunHealth>>,
) {
  const { totals } = usage;
  const model = (row: UsageBreakdown["models"][number]) => ({
    provider: row.provider,
    model: row.model,
    calls: row.modelCalls,
    total_tokens: row.totalTokens,
    cost_usd: row.costUsd,
  });
  const routineCost = new Map(usage.routines.map((routine) => [routine.id, routine.costUsd]));
  return {
    days,
    bot_id: botId,
    totals: {
      runs: totals.runs,
      calls: totals.modelCalls,
      input_tokens: totals.inputTokens,
      output_tokens: totals.outputTokens,
      ...(totals.tokensPartial && { tokens_partial: true }),
      cost_usd: totals.costUsd,
      unpriced_calls: totals.unpricedCalls ?? 0,
    },
    daily: usage.overTime.map((point) => ({
      date: point.date,
      calls: point.modelCalls,
      total_tokens: point.totalTokens,
      cost_usd: point.costUsd,
    })),
    top_models_by_calls: [...usage.models]
      .sort((a, b) => b.modelCalls - a.modelCalls)
      .slice(0, TOP)
      .map(model),
    top_models_by_cost: [...usage.models].sort(byCost).slice(0, TOP).map(model),
    top_bots_by_cost: [...usage.bots]
      .sort(byCost)
      .slice(0, TOP)
      .map((row) => ({
        bot_id: row.id,
        name: row.name,
        ...(row.deleted && { deleted: true }),
        calls: row.modelCalls,
        cost_usd: row.costUsd,
      })),
    routines: health.map((routine) => ({
      name: routine.name,
      runs: routine.runs,
      failures: routine.failures,
      slowest_run_seconds:
        routine.slowestMs === null ? null : Math.round(routine.slowestMs / 1_000),
      // A routine whose runs recorded no model calls spent nothing.
      cost_usd: routineCost.has(routine.routineId) ? routineCost.get(routine.routineId)! : 0,
    })),
  };
}
