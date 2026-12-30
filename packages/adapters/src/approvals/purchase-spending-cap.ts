export interface EvaluatePurchaseSpendingCapInput {
  /** Requested purchase amount in integer minor units (e.g. cents). */
  amountMinor: number;
  /** Optional per-purchase cap in integer minor units. */
  perPurchaseCapMinor?: number | null;
  /** Optional remaining period spending budget in integer minor units. */
  periodRemainingMinor?: number | null;
}

export type PurchaseSpendingCapDecision =
  | {
      allowed: true;
      perPurchaseRemainingMinor?: number;
      periodRemainingAfterMinor?: number;
    }
  | {
      allowed: false;
      reason: "invalid_amount" | "exceeds_per_purchase_cap" | "exceeds_period_limit";
      amountMinor: number;
      limitMinor?: number;
    };

/**
 * Evaluate a single purchase against both an optional per-purchase cap and the
 * remaining period budget (#6333). Applies in every approval mode including Never ask.
 */
export function evaluatePurchaseSpendingCap(
  input: EvaluatePurchaseSpendingCapInput,
): PurchaseSpendingCapDecision {
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor < 0) {
    return { allowed: false, reason: "invalid_amount", amountMinor: input.amountMinor };
  }

  if (
    input.perPurchaseCapMinor != null &&
    Number.isSafeInteger(input.perPurchaseCapMinor) &&
    input.amountMinor > input.perPurchaseCapMinor
  ) {
    return {
      allowed: false,
      reason: "exceeds_per_purchase_cap",
      amountMinor: input.amountMinor,
      limitMinor: input.perPurchaseCapMinor,
    };
  }

  if (
    input.periodRemainingMinor != null &&
    Number.isSafeInteger(input.periodRemainingMinor) &&
    input.amountMinor > input.periodRemainingMinor
  ) {
    return {
      allowed: false,
      reason: "exceeds_period_limit",
      amountMinor: input.amountMinor,
      limitMinor: input.periodRemainingMinor,
    };
  }

  return {
    allowed: true,
    ...(input.perPurchaseCapMinor != null
      ? { perPurchaseRemainingMinor: input.perPurchaseCapMinor - input.amountMinor }
      : {}),
    ...(input.periodRemainingMinor != null
      ? { periodRemainingAfterMinor: input.periodRemainingMinor - input.amountMinor }
      : {}),
  };
}
