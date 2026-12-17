import * as z from "zod";
import { Id } from "../ids.js";

export const UsageRecordSchema = z.object({
  id: Id,
  botId: Id.nullable(),
  runId: Id.nullable(),
  provider: z.string(),
  model: z.string(),
  inputTokens: z.number().int().nullable(),
  outputTokens: z.number().int().nullable(),
  cacheReadTokens: z.number().int().nullable().optional(),
  cacheWriteTokens: z.number().int().nullable().optional(),
  cacheWrite1hTokens: z.number().int().nullable().optional(),
  reasoningTokens: z.number().int().nullable().optional(),
  totalTokens: z.number().int().nullable().optional(),
  costUsd: z.number().nonnegative().nullable().optional(),
  costSource: z.string().nullable().optional(),
  pricingVersion: z.string().nullable().optional(),
  usageSource: z.string().nullable().optional(),
  callId: z.string().nullable().optional(),
  operationId: z.string().nullable().optional(),
  operationKind: z
    .enum(["answer", "setup", "retrieval", "subagent", "compaction", "image", "video"])
    .optional(),
  parentRunId: z.string().nullable().optional(),
  agentId: z.string().nullable().optional(),
  createdAt: z.string(),
});

export type UsageRecord = z.infer<typeof UsageRecordSchema>;

const UsageFigureSchema = z.enum([
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "costUsd",
  "cachedTokens",
]);
export type UsageFigure = z.infer<typeof UsageFigureSchema>;
/** The figures here that add up only the calls that reported them; some did not. */
const PartialFiguresSchema = z.array(UsageFigureSchema).optional();

/** A figure is null when no counted call is known to have used any. */
const UsageTotalsSchema = z.object({
  inputTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
  totalTokens: z.number().nullable().optional(),
  costUsd: z.number().nullable().optional(),
  modelCalls: z.number().optional(),
});
const UsageRowSchema = UsageTotalsSchema.required().extend({ partial: PartialFiguresSchema });
export const UsageSummarySchema = UsageTotalsSchema.extend({
  partial: PartialFiguresSchema,
  runs: z.number(),
  models: z.array(UsageRowSchema.extend({ provider: z.string(), model: z.string() })).optional(),
});
export type UsageSummary = z.infer<typeof UsageSummarySchema>;

export const UsageDateRangeSchema = z.enum(["today", "7d", "30d", "all"]);
export type UsageDateRange = z.infer<typeof UsageDateRangeSchema>;

export const UsageBreakdownInputSchema = z.object({
  /** Omit to add up every Space the member belongs to. */
  spaceId: Id.optional(),
  /** Omit or null to include every bot. */
  botId: Id.nullish(),
  provider: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  range: UsageDateRangeSchema.default("30d"),
});
export type UsageBreakdownInput = z.infer<typeof UsageBreakdownInputSchema>;

export const UsageBreakdownModelSchema = UsageRowSchema.extend({
  provider: z.string(),
  model: z.string(),
  /** Input read from the provider's cache, which `inputTokens` leaves out. */
  cachedTokens: z.number().nullable(),
});

export const UsageBreakdownPointSchema = UsageRowSchema.extend({
  /** The bucket's first day in the member's timezone, YYYY-MM-DD. */
  date: z.string(),
});

export const UsageBreakdownBotSchema = z.object({
  id: Id,
  /** Null for a bot removed without a record of its name. */
  name: z.string().nullable(),
  deleted: z.boolean(),
  runs: z.number(),
  inputTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
  totalTokens: z.number().nullable(),
  costUsd: z.number().nullable(),
  modelCalls: z.number(),
  partial: PartialFiguresSchema,
});
export type UsageBreakdownBot = z.infer<typeof UsageBreakdownBotSchema>;

export const UsageBreakdownRoutineSchema = UsageRowSchema.extend({
  /**
   * Null for everything no routine started: chats, messages from other bots, background work,
   * and the runs of a routine that was since deleted.
   */
  id: Id.nullable(),
  name: z.string().nullable(),
  /** The routine's bot, which tells two routines with one name apart. */
  botName: z.string().nullable(),
  runs: z.number(),
});

export const UsageBreakdownSchema = z.object({
  range: UsageDateRangeSchema,
  /** Each bot with usage in the range, for the bot selector. */
  bots: z.array(UsageBreakdownBotSchema),
  /** Every model used in the range, for the model selector. */
  modelOptions: z.array(z.object({ provider: z.string(), model: z.string() })),
  totals: UsageRowSchema.extend({
    runs: z.number(),
    /** compat-shim(after v0.31.0): `partial` with `totalTokens` says the same. */
    tokensPartial: z.boolean().optional(),
    /** Calls with no recorded price, whose spend no cost here includes. */
    unpricedCalls: z.number().optional(),
  }),
  models: z.array(UsageBreakdownModelSchema),
  /** The selection split by the routine that started each run, largest first. */
  routines: z.array(UsageBreakdownRoutineSchema),
  /** One point per day, or per month for an all-time history longer than two months. */
  overTimeUnit: z.enum(["day", "month"]),
  overTime: z.array(UsageBreakdownPointSchema),
});
export type UsageBreakdown = z.infer<typeof UsageBreakdownSchema>;

/** One rolling allowance of a model subscription the member signed in with. */
export const PlanLimitWindowSchema = z.object({
  period: z.enum(["session", "week", "month"]),
  usedPercent: z.number().min(0).max(100),
  resetsAt: z.string().nullable(),
});
export type PlanLimitWindow = z.infer<typeof PlanLimitWindowSchema>;

/** Freshness of a provider subscription allowance reading. */
const PlanLimitsStatusSchema = z.enum(["ok", "stale", "unavailable"]);
export type PlanLimitsStatus = z.infer<typeof PlanLimitsStatusSchema>;

/** A subscription connection's allowances, as its provider last reported them. */
export const PlanLimitsSchema = z
  .object({
    credentialId: z.string(),
    /** The subscription's name. */
    name: z.string(),
    /** The connection's own name, which tells two sign-ins to one subscription apart. */
    label: z.string(),
    /** Freshness of the reading; omitted by older servers means "ok". */
    status: PlanLimitsStatusSchema.optional(),
    /** ISO timestamp of the last successful provider read, if any. */
    fetchedAt: z.string().nullable().optional(),
    windows: z.array(PlanLimitWindowSchema),
  })
  .refine((plan) => plan.windows.length > 0 || plan.status === "unavailable", {
    message: "Available plan limits must include at least one window",
  });
export type PlanLimits = z.infer<typeof PlanLimitsSchema>;

/** What a person's files take against the deployment's per-person limit; no limit means null. */
export const StorageUsageSchema = z.object({
  usedBytes: z.number().int().nonnegative(),
  limitBytes: z.number().int().positive().nullable(),
});
export type StorageUsage = z.infer<typeof StorageUsageSchema>;

/**
 * What takes a person's storage across their Spaces: files by bot, the biggest families they
 * alone own, the computer homes, and bytes this manager will not delete.
 */
export const StorageBreakdownSchema = z.object({
  homeBytes: z.number().int().nonnegative(),
  /** Screenshots, chat cards, and files in a Space the person has left. */
  keptBytes: z.number().int().nonnegative(),
  /** The person's bytes in a file other people also have versions of. */
  sharedBytes: z.number().int().nonnegative(),
  bots: z.array(
    z.object({
      botId: z.string().nullable(),
      name: z.string().nullable(),
      bytes: z.number().int().nonnegative(),
      files: z.number().int().nonnegative(),
    }),
  ),
  /** Largest first, capped. `id` is the family id `usage.removeStoredFile` takes. */
  files: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      botId: z.string().nullable(),
      bytes: z.number().int().nonnegative(),
      versions: z.number().int().positive(),
    }),
  ),
});
export const PlanLimitsInputSchema = z
  .object({
    refresh: z.boolean().optional(),
    /** Limit `refresh` to one connection; other eligible connections reuse their cache. */
    credentialId: Id.optional(),
    /** Opt-in for clients that render unavailable states (`windows: []`); omitted keeps only readable plans for older clients. */
    includeUnavailable: z.boolean().optional(),
  })
  .optional();

/** Remaining percentage of one allowance window, clamped to 0..100. */
export function planWindowRemainingPercent(window: Pick<PlanLimitWindow, "usedPercent">): number {
  return Math.min(100, Math.max(0, 100 - window.usedPercent));
}

/**
 * How used the subscription with the most room is. Each one is only as open as its fullest
 * allowance, so a nearly spent session on one plan does not read as the member being out.
 */
export function planUsagePercent(plans: readonly PlanLimits[]): number | null {
  const readable = plans.filter((plan) => plan.windows.length > 0);
  if (!readable.length) return null;
  return Math.min(
    ...readable.map((plan) => Math.max(...plan.windows.map((window) => window.usedPercent))),
  );
}
