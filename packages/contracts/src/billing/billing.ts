import * as z from "zod";
import type { ComputerSize, DevSandboxSize } from "../computers/computer.js";
import { ComputerSizeSchema } from "../computers/computer.js";

export const MODEL_CREDIT_AMOUNTS = [2000, 5000, 10000, 20000] as const;
/** Amounts no longer offered that existing purchases and subscriptions may still carry. */
export const RETIRED_MODEL_CREDIT_AMOUNTS = [1000, 3000, 50000] as const;

/** Credits per dollar of allowance value. */
const CREDITS_PER_DOLLAR = 100;

export function usdToCredits(usd: number): number {
  return Math.max(0, Math.round(usd * CREDITS_PER_DOLLAR));
}

export function centsToCredits(cents: number): number {
  return Math.max(0, Math.round((cents * CREDITS_PER_DOLLAR) / 100));
}

/** How many times the smallest plan's usage an amount buys, e.g. 2.5 for $50. */
export function planUsageMultiple(amountCents: number): number {
  return amountCents / MODEL_CREDIT_AMOUNTS[0];
}

/**
 * The allowance rate for historical runs and providers that cannot confirm their machine size.
 */
export const SANDBOX_HOURLY_COST_MICROS = 200_000;
export const SANDBOX_SIZE_HOURLY_COST_MICROS = {
  standard: 50_000,
  large: 100_000,
  xlarge: SANDBOX_HOURLY_COST_MICROS,
} satisfies Record<ComputerSize, number>;

export const DEV_SANDBOX_SIZE_HOURLY_COST_MICROS = {
  small: 25_000,
  ...SANDBOX_SIZE_HOURLY_COST_MICROS,
} satisfies Record<DevSandboxSize, number>;

/** How quickly a size uses the computer allowance relative to Standard. */
export function computerSizeUsageRate(size: ComputerSize): number {
  return SANDBOX_SIZE_HOURLY_COST_MICROS[size] / SANDBOX_SIZE_HOURLY_COST_MICROS.standard;
}

export function computerSizesUpTo(max: ComputerSize): ComputerSize[] {
  return ComputerSizeSchema.options.slice(0, ComputerSizeSchema.options.indexOf(max) + 1);
}

export function devSandboxSizesUpTo(max: ComputerSize): DevSandboxSize[] {
  return ["small", ...computerSizesUpTo(max)];
}
/** What a trial may spend on computers, in cents; ending the trial early starts the full allowance. */
export const TRIAL_SANDBOX_ALLOWANCE_CENTS = 100;
/** The share of a monthly credit plan an organization may also spend on computers. */
export const CREDITS_SANDBOX_ALLOWANCE_PERCENT = 20;
/** The share of a plan's monthly price an organization may spend on included speech. */
export const SPEECH_ALLOWANCE_PERCENT = 20;
/** What a paid plan may spend each month on hosted image and video generation, in cents. */
export const MEDIA_ALLOWANCE_CENTS = 100;

/** Computer hours an allowance in cents buys. */
export function sandboxAllowanceHours(
  allowanceCents: number,
  hourMicros = SANDBOX_HOURLY_COST_MICROS,
): number {
  return (allowanceCents * 10_000) / hourMicros;
}

export const ByokTierSchema = z.enum(["standard", "pro", "max", "ultra"]);
export type ByokTier = z.infer<typeof ByokTierSchema>;

export interface ByokTierTerms {
  name: string;
  /** Monthly price in cents; `null` on Standard makes the plan free, and hides any other tier. */
  monthlyPriceCents: number | null;
  /** Yearly price in cents; `null` offers the tier monthly only. */
  annualPriceCents: number | null;
  /** What the organization may spend on computers each month, in cents. */
  computerAllowanceCents: number;
  computerSize: ComputerSize;
  /** Relative included AI usage compared to Standard (e.g. 3×, 7×, 20×). */
  aiUsageMultiple: number;
  /** Monthly included AI allowance in cents, granted each monthly window on paid unified plans. */
  includedCreditCents: number;
}

/**
 * Paid plans, in order. Every tier includes AI usage out of the box plus unlimited use of
 * connected own keys/subscriptions; higher tiers multiply AI usage and add bigger computers.
 */
export const BYOK_TIERS: Record<ByokTier, ByokTierTerms> = {
  standard: {
    name: "Standard",
    monthlyPriceCents: 2000,
    annualPriceCents: 19200,
    computerAllowanceCents: 750,
    computerSize: "standard",
    aiUsageMultiple: 1,
    includedCreditCents: 500,
  },
  pro: {
    name: "Pro",
    monthlyPriceCents: 5000,
    annualPriceCents: 48000,
    computerAllowanceCents: 2000,
    computerSize: "large",
    aiUsageMultiple: 3,
    includedCreditCents: 1500,
  },
  max: {
    name: "Max",
    monthlyPriceCents: 10000,
    annualPriceCents: 96000,
    computerAllowanceCents: 4000,
    computerSize: "xlarge",
    aiUsageMultiple: 7,
    includedCreditCents: 3500,
  },
  ultra: {
    name: "Ultra",
    monthlyPriceCents: 20000,
    annualPriceCents: 192000,
    computerAllowanceCents: 12000,
    computerSize: "xlarge",
    aiUsageMultiple: 20,
    includedCreditCents: 10000,
  },
};

/**
 * Whether a subscribed price is a unified AI-included plan (as opposed to an older BYOK-only
 * subscription at the retired $15/$49/$99/$199 or $144/$468/$948/$1,908 rates).
 */
export function isUnifiedPlanPrice(
  tier: ByokTier,
  interval: ByokInterval,
  amountCents: number | null | undefined,
): boolean {
  if (!amountCents) return false;
  const expected = byokTierPriceCents(tier, interval);
  return expected !== null && amountCents >= expected;
}

/** Whether a billing snapshot or database record belongs to a unified AI-included plan. */
export function isUnifiedPlanSubscription(
  billing:
    | {
        creditAmountCents?: number | null;
        byokTier?: string | null;
        byokInterval?: string | null;
        byokPriceCents?: number | null;
      }
    | null
    | undefined,
): boolean {
  if (!billing || billing.creditAmountCents) return false;
  const tier = ByokTierSchema.catch("standard").parse(billing.byokTier ?? "standard");
  const interval: ByokInterval = billing.byokInterval === "year" ? "year" : "month";
  return isUnifiedPlanPrice(tier, interval, billing.byokPriceCents);
}

/** The tier's price for new subscriptions billed every `interval`; null when it is not offered. */
export function byokTierPriceCents(tier: ByokTier, interval: ByokInterval): number | null {
  if (BYOK_TIERS.standard.monthlyPriceCents === null) return null;
  const terms = BYOK_TIERS[tier];
  if (terms.monthlyPriceCents === null) return null;
  return interval === "year" ? terms.annualPriceCents : terms.monthlyPriceCents;
}
/**
 * An invited friend's first trial, in weeks; the invite copy and the trial both read it. The copy
 * is written for a plural number of weeks, so check its wording in every language if this changes.
 */
export const INVITED_TRIAL_WEEKS = 2;
/** Length of a new organization's free trial of the own-model plan, in days. */
export const TRIAL_DAYS = 7;
export const ByokIntervalSchema = z.enum(["month", "year"]);
export type ByokInterval = z.infer<typeof ByokIntervalSchema>;
export const ByokPlanQuoteSchema = z.object({
  tier: ByokTierSchema,
  interval: ByokIntervalSchema,
  state: z.enum(["active", "trialing"]),
  amountCents: z.number().int().positive(),
  nextAmountCents: z.number().int().positive(),
});
export type ByokPlanQuote = z.infer<typeof ByokPlanQuoteSchema>;
export const DEFAULT_MONTHLY_CREDIT_AMOUNT = MODEL_CREDIT_AMOUNTS[0];
export const ModelCreditAmountSchema = z.union(
  MODEL_CREDIT_AMOUNTS.map((amount) => z.literal(amount)),
);
export type ModelCreditAmount = z.infer<typeof ModelCreditAmountSchema>;
/** An amount a purchase or monthly plan may already carry, retired ones included. */
export const HeldCreditAmountSchema = z.union(
  [...MODEL_CREDIT_AMOUNTS, ...RETIRED_MODEL_CREDIT_AMOUNTS].map((amount) => z.literal(amount)),
);
export type HeldCreditAmount = z.infer<typeof HeldCreditAmountSchema>;

/** The amounts to pick from, keeping a plan's retired amount so it still shows as chosen. */
export function creditAmountChoices(
  current: HeldCreditAmount,
  offered: readonly ModelCreditAmount[] = MODEL_CREDIT_AMOUNTS,
): HeldCreditAmount[] {
  const choices: HeldCreditAmount[] = [...offered];
  return choices.includes(current) ? choices : [...choices, current];
}

/** Which native app checkout returns to, when it should leave the browser. */
export const BillingClientSchema = z.enum(["mobile", "exact", "desktop"]).optional();
export type BillingClient = z.infer<typeof BillingClientSchema>;

/** The deep links the API uses to return checkout to each native app. */
export const MOBILE_BILLING_CALLBACK_URL = "rakazo://billing";
export const EXACT_BILLING_CALLBACK_URL = "rakazo-exact://billing-checkout";

export const BILLING_CANCELLATION_REASONS = [
  "too_expensive",
  "missing_features",
  "switched_service",
  "unused",
  "customer_service",
  "too_complex",
  "low_quality",
  "other",
] as const;
export type BillingCancellationReason = (typeof BILLING_CANCELLATION_REASONS)[number];

export const SELF_HOST_URL = "https://rakazo.com/docs/self-host";

export const BillingStatusSchema = z.object({
  funding: z.enum(["byok", "credits"]).nullable().optional(),
  balanceUsd: z.number().optional(),
  monthlyAmountCents: z.number().int().positive().nullable().optional(),
  /** How much of the monthly plan's allowance is spent; only on a live monthly plan. */
  planUsage: z
    .object({
      usedPercent: z.number().min(0).max(100),
      resetsAt: z.string(),
      /** Purchased extra usage left, in dollars; it is spent after the monthly allowance. */
      extraUsd: z.number().nonnegative().optional(),
      /** Purchased or granted extra credits left (abstract credits, not raw dollars). */
      extraCredits: z.number().int().nonnegative().optional(),
    })
    .optional(),
  /** True when the organization is on a unified AI-included plan (usage/credits UI instead of raw dollars). */
  unifiedPlan: z.literal(true).optional(),
  /** Paywall layout experiment variant for new subscribers. */
  paywallLayout: z.enum(["picker", "cards"]).optional(),
  /** The server accepts a quoted amount and checks it before changing a monthly plan. */
  canChangeMonthlyCredits: z.literal(true).optional(),
  creditPurchasesEnabled: z.boolean().optional(),
  /** The credit amounts the organization may buy now. Absent from older servers, which offer all. */
  creditAmounts: z.array(ModelCreditAmountSchema).optional(),
  /** Monthly price of the own-key plan, as subscribed when the organization has it; `null` when free. */
  byokPriceCents: z.number().int().positive().nullable().optional(),
  /** How often `byokPriceCents` bills. Absent from older servers, which bill monthly. */
  byokInterval: ByokIntervalSchema.optional(),
  /** Yearly price of the own-key plan's tier for new subscriptions, when offered. */
  byokAnnualPriceCents: z.number().int().positive().nullable().optional(),
  /** The own-key plan's tier: the subscribed one, else Standard. Absent from older servers. */
  byokTier: ByokTierSchema.optional(),
  /** The server checks the plan terms the owner confirms before charging for a change. */
  canChangeByokPlan: z.literal(true).optional(),
  /** The provider can start paid billing before the trial ends. */
  canEndTrial: z.literal(true).optional(),
  /** The server checks the chosen renewal terms before keeping a trial. */
  canRenewByokTrial: z.literal(true).optional(),
  /** The app store whose purchases of the own-key plan this server takes. */
  storeBilling: z.enum(["google-play"]).optional(),
  /** The own-key plan can be bought through the App Store now. */
  appStoreBilling: z.literal(true).optional(),
  storeManaged: z.literal(true).optional(),
  /** The store keeps billing until the subscriber cancels there, even once the account is deleted. */
  storeCancelRequired: z.literal(true).optional(),
  /** The tiers on offer, in order; absent when the own-key plan is free. */
  byokTiers: z
    .array(
      z.object({
        tier: ByokTierSchema,
        name: z.string(),
        monthlyPriceCents: z.number().int().positive(),
        annualPriceCents: z.number().int().positive().nullable(),
        computerSize: ComputerSizeSchema,
        computerHours: z.number().nonnegative(),
        /** The advertised size is a maximum and hours are measured at Standard. */
        computerSizeChoice: z.literal(true).optional(),
        /** Relative included AI usage compared to Standard (e.g. 1, 3, 7, 20). */
        aiUsageMultiple: z.number().positive().optional(),
      }),
    )
    .optional(),
  /** End of an unpaid own-key organization's free period. */
  byokFreeUntil: z.string().nullable().optional(),
  /** The organization's free period has run out and it has never subscribed. */
  freePeriodEnded: z.literal(true).optional(),
  access: z.boolean(),
  /** Only organization owners start checkout or open the billing portal. */
  canManage: z.boolean(),
  trialAvailable: z.boolean(),
  trialDays: z.number().int().nonnegative(),
  state: z.enum([
    "none",
    "trialing",
    "active",
    "past_due",
    "incomplete",
    "unpaid",
    "paused",
    "canceled",
  ]),
  price: z
    .object({
      amount: z.number().int().nonnegative(),
      currency: z.string(),
      interval: z.enum(["day", "week", "month", "year"]),
      intervalCount: z.number().int().positive(),
    })
    .nullable(),
  seats: z.number().int().nonnegative(),
  trialEndsAt: z.string().nullable(),
  currentPeriodEndsAt: z.string().nullable(),
  cancelAtPeriodEnd: z.boolean(),
  hasCustomer: z.boolean(),
  /** Computer hours left in the current allowance period; absent when computers have no limit. */
  computerHoursLeft: z.number().nonnegative().nullable().optional(),
  /** Hours are counted at the Standard size's rate; larger sizes use them faster. */
  standardComputerHours: z.literal(true).optional(),
  /** Next allowance renewal, distinct from a yearly subscription payment. */
  computerHoursResetAt: z.string().nullable().optional(),
  /**
   * This period's balance for hosted image and video generation, apart from computer hours;
   * absent where hosted media is not metered or the plan includes none.
   */
  media: z
    .object({ leftCents: z.number().int().nonnegative(), limitCents: z.number().int().positive() })
    .optional(),
  /** Present once the organization has subscribed: its invite link and free months earned. */
  referral: z
    .object({ url: z.string().url(), rewards: z.number().int().nonnegative() })
    .nullable()
    .optional(),
});
export type BillingStatus = z.infer<typeof BillingStatusSchema>;

/**
 * The hosted-model credit balance, or null for a member who only runs on their own keys and
 * subscriptions. A balance left after switching to an own key still pays, so it still counts.
 */
export function modelCreditsUsd(status: BillingStatus | null | undefined): number | null {
  if (!status) return null;
  const balance = status.balanceUsd ?? 0;
  return status.funding === "credits" || balance > 0 ? balance : null;
}

/**
 * Whether regular Rakazo credits or the monthly included AI allowance have run out.
 * Returns null for BYOK accounts with no credit balance, or while balance/allowance remains.
 */
export function creditsExhausted(
  status: BillingStatus | null | undefined,
): "plan" | "credits" | null {
  if (!status) return null;
  if (status.planUsage) {
    const extraCredits = status.planUsage.extraCredits ?? 0;
    const extraUsd = status.planUsage.extraUsd ?? 0;
    return status.planUsage.usedPercent >= 100 && extraCredits <= 0 && extraUsd <= 0
      ? "plan"
      : null;
  }
  const balance = modelCreditsUsd(status);
  return balance !== null && balance <= 0 ? "credits" : null;
}

/** The credit amounts to offer, as the server allows them. */
export function offeredCreditAmounts(
  status: Pick<BillingStatus, "creditAmounts"> | null | undefined,
): readonly ModelCreditAmount[] {
  return status?.creditAmounts ?? MODEL_CREDIT_AMOUNTS;
}

/** A subscription that stopped for want of a payment: it resumes from the billing portal. */
export function paymentOverdue(status: BillingStatus): boolean {
  return (
    !status.access &&
    status.hasCustomer &&
    (status.state === "past_due" || status.state === "unpaid" || status.state === "paused")
  );
}

/** An owner whose stopped or unfinished subscription is fixed in the billing portal. */
export function billingPortalOffered(status: BillingStatus): boolean {
  return (
    status.canManage &&
    status.hasCustomer &&
    (paymentOverdue(status) ||
      status.state === "past_due" ||
      status.state === "incomplete" ||
      status.state === "canceled")
  );
}

/** A trial set to cancel, which gets no computer hours until it is renewed. */
export function isCancelledTrial(status: BillingStatus): boolean {
  return status.state === "trialing" && status.cancelAtPeriodEnd;
}

/** Store subscriptions are changed in the store, even when the owner can open its portal. */
function canChangeOwnKeyPlan(status: BillingStatus): boolean {
  return (
    status.canManage &&
    !status.storeManaged &&
    status.funding === "byok" &&
    !status.byokFreeUntil &&
    !status.monthlyAmountCents
  );
}

/**
 * Whether an owner can keep a cancelled own-key trial by picking the plan it continues on. Other
 * cancelled trials are renewed in the billing portal.
 */
export function byokTrialRenewalOffered(status: BillingStatus): boolean {
  return Boolean(
    canChangeOwnKeyPlan(status) &&
      isCancelledTrial(status) &&
      status.byokPriceCents &&
      status.byokTiers?.length,
  );
}

/** Why computers ran out of hours: a trial's smaller allowance, a cancelled trial, or the plan's. */
export function computerHoursOut(status: BillingStatus): "trial" | "cancelled_trial" | "plan" {
  if (status.state !== "trialing") return "plan";
  return status.cancelAtPeriodEnd ? "cancelled_trial" : "trial";
}

/** The percent a yearly own-key price saves over twelve months at `monthlyCents`. */
export function byokYearlySavingsPercent(monthlyCents: number, annualCents: number): number {
  return Math.round((1 - annualCents / (monthlyCents * 12)) * 100);
}

/**
 * What switching a paid monthly own-key plan to yearly saves, in percent, or null when the switch
 * is not offered: not the owner, no live monthly plan, or a yearly price that saves nothing.
 */
export function byokYearlySwitchSavings(status: BillingStatus): number | null {
  if (
    !canChangeOwnKeyPlan(status) ||
    status.byokInterval === "year" ||
    status.cancelAtPeriodEnd ||
    (status.state !== "active" && status.state !== "trialing") ||
    !status.byokPriceCents ||
    !status.byokAnnualPriceCents
  )
    return null;
  const savings = byokYearlySavingsPercent(status.byokPriceCents, status.byokAnnualPriceCents);
  return savings > 0 ? savings : null;
}

/**
 * Whether an owner can move the own-key plan to another tier: a paid-up plan with no monthly
 * credits that is not cancelling, and another tier to move to.
 */
export function byokTierChangeOffered(status: BillingStatus): boolean {
  return Boolean(
    canChangeOwnKeyPlan(status) &&
      !status.cancelAtPeriodEnd &&
      (status.state === "active" || status.state === "trialing") &&
      status.byokPriceCents &&
      (status.byokTiers?.length ?? 0) > 1,
  );
}
