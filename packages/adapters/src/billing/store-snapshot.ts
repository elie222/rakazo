import { createHash } from "node:crypto";
import type { BillingSubscriptionSnapshot, BillingSubscriptionStatus } from "@rakazo/adapter-kit";
import type { StorePlanTerms } from "@rakazo/contracts";
import type { z } from "zod";
import { parseJsonText } from "../webhooks/oidc-push-verifier.js";

export function parseStoreBillingConfig<T>(
  raw: string | undefined,
  schema: z.ZodType<T>,
  errorMessage: string,
): T | undefined {
  if (!raw?.trim()) return undefined;
  const parsed = schema.safeParse(parseJsonText(raw));
  if (!parsed.success) throw new Error(errorMessage);
  return parsed.data;
}

/**
 * Builds the billing snapshot shared by Google Play and App Store subscriptions.
 * Pricing and allowance eligibility come strictly from the cataloged store SKU (`plan`),
 * never from the billing configuration, so web price changes cannot silently reclassify existing store SKUs.
 */
export function storeSubscriptionSnapshot(input: {
  prefix: "play" | "apple";
  idSource: string;
  subscriptionItemId: string;
  priceId: string;
  status: BillingSubscriptionStatus;
  plan: StorePlanTerms;
  trialEndsAt: Date | null;
  currentPeriodStartsAt: Date | null;
  currentPeriodEndsAt: Date | null;
  cancelAtPeriodEnd: boolean;
  endedAt: Date | null;
  paidAt?: Date;
}): BillingSubscriptionSnapshot {
  return {
    // Subscription ids can reach analytics. Keep purchase tokens and transaction ids out of them.
    subscriptionId: `${input.prefix}_${createHash("sha256").update(input.idSource).digest("hex")}`,
    subscriptionItemId: input.subscriptionItemId,
    priceId: input.priceId,
    status: input.status,
    seats: 1,
    trialEndsAt: input.trialEndsAt,
    currentPeriodStartsAt: input.currentPeriodStartsAt,
    currentPeriodEndsAt: input.currentPeriodEndsAt,
    cancelAtPeriodEnd: input.cancelAtPeriodEnd,
    endedAt: input.endedAt,
    ...(input.paidAt ? { paidAt: input.paidAt } : {}),
    byokPlan: true,
    byokPriceCents: input.plan.priceCents,
    byokInterval: input.plan.interval,
    byokTier: input.plan.tier,
  };
}
