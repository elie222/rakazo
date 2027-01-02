import type { SecretStore } from "@rakazo/adapter-kit";
import type { PlanLimits, UsageBreakdown, UsageFigure } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { readRoutineRunHealth, readUsageBreakdown, usageWindowStart } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { kickModelCredentialRefresh } from "../models/model-credential-refresh.js";
import type { RunSource } from "../runs/assembly/run-context.js";
import type { FleetRun } from "../tools/fleet-tools.js";
import { resolveBot } from "../tools/fleet-tools.js";
import { planLimitsReader, readMemberPlanLimits } from "./plan-limits.js";
import type { readUsageArgs } from "./read-usage.tool-definition.js";
import { READ_USAGE_OUTSIDE_ERROR } from "./read-usage.tool-definition.js";

const TOP = 5;
const ROUTINES = 20;

type Args = ReturnType<typeof readUsageArgs.parse>;
type Costed = { costUsd: number | null };
type PartlyKnown = { partial?: UsageFigure[] };

const costView = (row: Costed & PartlyKnown) => ({
  cost_usd: row.costUsd,
  ...(row.partial?.includes("costUsd") && { cost_partial: true }),
});
const tokensPartial = (row: PartlyKnown) =>
  row.partial?.includes("totalTokens") && { tokens_partial: true };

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
 * Why this run may not read the member's spend: only a run they started, in a chat that is theirs
 * (their private chat, or their own bot's chat outside any group or channel), with no outside
 * message taken in since, may.
 */
export function readUsageRefusal(
  source: Pick<RunSource, "ownerStartedRun" | "messagingChannelRun">,
  ownChat: boolean,
  receivedOutsideMessage: boolean,
) {
  if (!source.ownerStartedRun || source.messagingChannelRun || !ownChat || receivedOutsideMessage) {
    return READ_USAGE_OUTSIDE_ERROR;
  }
}

/**
 * Whether only the member running this sees its replies, and they asked: their private chat, or
 * their own bot's chat outside any group. A routine run counts only when they wrote the routine,
 * so a routine prompt someone else wrote cannot fetch the tester's spend.
 */
export async function isOwnUsageChat(
  prisma: PrismaClient,
  ctx: {
    run: { userId: string; trigger: string; routineId: string | null };
    bot: { userId: string };
    thread: { groupId: string | null; memberUserId: string | null };
  },
) {
  const { run, bot, thread } = ctx;
  if (thread.groupId) return false;
  if (
    thread.memberUserId !== run.userId &&
    !(thread.memberUserId == null && bot.userId === run.userId)
  )
    return false;
  if (run.trigger !== "routine") return true;
  if (!run.routineId) return false;
  const routine = await prisma.routine.findUnique({
    where: { id: run.routineId },
    select: { userId: true },
  });
  return routine?.userId === run.userId;
}

/**
 * What the member running this bot used, and how their routines ran, read only through the shared
 * usage breakdown and routine history over one window, with their subscription allowances now. It
 * changes nothing of theirs; an expired sign-in is only refreshed, as when Settings reads it.
 */
export async function readUsage(
  prisma: PrismaClient,
  secretStore: SecretStore,
  run: FleetRun,
  args: Args,
  reader = planLimitsReader,
) {
  let bot = { id: run.botId };
  if (args.bot_id && args.bot_id !== run.botId) {
    const target = await resolveBot(prisma, run, { bot_id: args.bot_id });
    if ("error" in target) return { error: target.error };
    bot = { id: target.id };
  }
  // Started first so a slow provider overlaps the usage reads; a failure never costs those.
  const plans = bestEffort(
    "read subscription allowances for read_usage",
    readMemberPlanLimits(prisma, secretStore, run.userId, reader, (secretId, provider) =>
      kickModelCredentialRefresh(prisma, secretStore, run, secretId, provider),
    ),
  );
  const usage = await readUsageBreakdown(
    prisma,
    { userId: run.userId },
    { spaceId: run.spaceId, botId: bot.id, range: "30d" },
    { days: args.days },
  );
  const health = await readRoutineRunHealth(
    prisma,
    { userId: run.userId, spaceId: run.spaceId, botId: bot.id },
    await usageWindowStart(prisma, run.userId, args.days),
    ROUTINES,
  );
  return {
    ...usageView(args.days, bot.id, usage, health),
    plan_limits: planLimitsView((await plans) ?? []),
  };
}

/** The connection's label stays out: it can be the account's email address. */
function planLimitsView(plans: PlanLimits[]) {
  if (!plans.length) return "unavailable";
  return plans.map((plan) => ({
    plan: plan.name,
    current: plan.status === "ok",
    read_at: plan.fetchedAt ?? null,
    windows: plan.windows.map((window) => ({
      period: window.period,
      used_percent: window.usedPercent,
      resets_at: window.resetsAt,
    })),
  }));
}

type RoutineView = {
  name: string | null;
  runs: number;
  failures: number;
  slowest_run_seconds: number | null;
  cost_usd: number | null;
  cost_partial?: boolean;
};

/** Every routine either source knows: one with spend but no run of its own still shows. */
function routineViews(
  usage: UsageBreakdown,
  health: Awaited<ReturnType<typeof readRoutineRunHealth>>,
): { routines: RoutineView[]; complete: boolean } {
  const spend = new Map(
    usage.routines.flatMap((routine) => (routine.id ? [[routine.id, routine] as const] : [])),
  );
  const views: RoutineView[] = health.routines.map((routine) => ({
    name: routine.name,
    runs: routine.runs,
    failures: routine.failures,
    slowest_run_seconds: routine.slowestMs === null ? null : Math.round(routine.slowestMs / 1_000),
    // A routine whose runs recorded no model calls spent nothing.
    ...costView(spend.get(routine.routineId) ?? { costUsd: 0 }),
  }));
  const shown = new Set(health.routines.map((routine) => routine.routineId));
  for (const [id, routine] of spend) {
    if (shown.has(id)) continue;
    views.push({
      name: routine.name,
      runs: 0,
      failures: 0,
      slowest_run_seconds: null,
      ...costView(routine),
    });
  }
  return {
    routines: views.slice(0, ROUTINES),
    complete: health.complete && views.length <= ROUTINES,
  };
}

function usageView(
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
    ...tokensPartial(row),
    ...costView(row),
  });
  const routines = routineViews(usage, health);
  return {
    days,
    bot_id: botId,
    totals: {
      runs: totals.runs,
      calls: totals.modelCalls,
      input_tokens: totals.inputTokens,
      output_tokens: totals.outputTokens,
      total_tokens: totals.totalTokens,
      ...tokensPartial(totals),
      ...(totals.partial?.includes("inputTokens") && { input_tokens_partial: true }),
      ...(totals.partial?.includes("outputTokens") && { output_tokens_partial: true }),
      ...costView(totals),
      unpriced_calls: totals.unpricedCalls ?? 0,
    },
    daily: usage.overTime.map((point) => ({
      date: point.date,
      calls: point.modelCalls,
      total_tokens: point.totalTokens,
      ...tokensPartial(point),
      ...costView(point),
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
        ...costView(row),
      })),
    routines: routines.routines,
    routines_complete: routines.complete,
  };
}
