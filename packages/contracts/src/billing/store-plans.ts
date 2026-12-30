import type { ByokInterval, ByokTier } from "./billing.js";

export type StorePlanGeneration = "legacy" | "unified";

export interface StorePlanTerms {
  tier: ByokTier;
  interval: ByokInterval;
  /** USD reference price in cents for allowance eligibility. Stores set local charges. */
  priceCents: number;
}

/**
 * USD reference prices in cents for store-managed Standard subscriptions, separated by
 * product generation so changing plan prices in the billing configuration never silently reclassifies existing store SKUs.
 *
 * - `legacy`: $15/mo ($144/yr) BYOK-only store products (no monthly included AI credits).
 * - `unified`: $20/mo ($192/yr) Standard store products with monthly included AI credits.
 */
export const STORE_STANDARD_PRICES: Record<StorePlanGeneration, Record<ByokInterval, number>> = {
  legacy: { month: 1500, year: 14400 },
  unified: { month: 2000, year: 19200 },
};

export function storeStandardPlan(
  generation: StorePlanGeneration,
  interval: ByokInterval,
): StorePlanTerms {
  return {
    tier: "standard",
    interval,
    priceCents: STORE_STANDARD_PRICES[generation][interval],
  };
}
