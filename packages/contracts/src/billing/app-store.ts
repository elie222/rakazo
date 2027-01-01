import type { StorePlanTerms } from "./store-plans.js";
import { STORE_STANDARD_PRICES, storeStandardPlan } from "./store-plans.js";

/**
 * Legacy $15/mo ($144/yr) BYOK-only App Store products. Kept supported for existing subscribers
 * and releases that still offer these ids.
 */
export const APP_STORE_OWN_KEY = {
  /** Each carries a one-week free introductory offer. */
  trial: { month: "own_key_monthly", year: "own_key_yearly" },
  /** The same plans for owners who already had a trial: Apple would give its own offer regardless. */
  paid: { month: "own_key_monthly_paid", year: "own_key_yearly_paid" },
  /** USD reference prices for these legacy BYOK-only products. */
  priceCents: STORE_STANDARD_PRICES.legacy,
} as const;

/**
 * Current $20/mo ($192/yr) unified Standard App Store products with monthly included AI credits.
 * Mobile prefers these once active in App Store Connect and falls back to `APP_STORE_OWN_KEY`.
 */
export const APP_STORE_STANDARD = {
  trial: { month: "standard_monthly", year: "standard_yearly" },
  paid: { month: "standard_monthly_paid", year: "standard_yearly_paid" },
  priceCents: STORE_STANDARD_PRICES.unified,
} as const;

const APP_STORE_PRODUCTS: Record<string, StorePlanTerms> = {
  [APP_STORE_OWN_KEY.trial.month]: storeStandardPlan("legacy", "month"),
  [APP_STORE_OWN_KEY.trial.year]: storeStandardPlan("legacy", "year"),
  [APP_STORE_OWN_KEY.paid.month]: storeStandardPlan("legacy", "month"),
  [APP_STORE_OWN_KEY.paid.year]: storeStandardPlan("legacy", "year"),
  [APP_STORE_STANDARD.trial.month]: storeStandardPlan("unified", "month"),
  [APP_STORE_STANDARD.trial.year]: storeStandardPlan("unified", "year"),
  [APP_STORE_STANDARD.paid.month]: storeStandardPlan("unified", "month"),
  [APP_STORE_STANDARD.paid.year]: storeStandardPlan("unified", "year"),
};

export const APP_STORE_PRODUCT_IDS: readonly string[] = Object.keys(APP_STORE_PRODUCTS);

export function appStorePlanForProduct(productId: string | undefined): StorePlanTerms | null {
  return productId ? (APP_STORE_PRODUCTS[productId] ?? null) : null;
}

/** Tells an App Store purchase apart from a Google Play token wherever either is stored. */
export const APP_STORE_TOKEN_PREFIX = "app-store:";

export const APP_STORE_SUBSCRIPTIONS_URL = "https://apps.apple.com/account/subscriptions";
