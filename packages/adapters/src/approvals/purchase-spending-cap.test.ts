import { describe, expect, it } from "vitest";
import { evaluatePurchaseSpendingCap } from "./purchase-spending-cap.js";

describe("evaluatePurchaseSpendingCap", () => {
  it("refuses a single purchase over the per-purchase cap even when period budget has room", () => {
    expect(
      evaluatePurchaseSpendingCap({
        amountMinor: 15_000,
        perPurchaseCapMinor: 10_000,
        periodRemainingMinor: 50_000,
      }),
    ).toEqual({
      allowed: false,
      reason: "exceeds_per_purchase_cap",
      amountMinor: 15_000,
      limitMinor: 10_000,
    });
  });

  it("refuses a purchase over the remaining period limit and rejects invalid amounts", () => {
    expect(
      evaluatePurchaseSpendingCap({
        amountMinor: 8_000,
        perPurchaseCapMinor: 10_000,
        periodRemainingMinor: 5_000,
      }),
    ).toEqual({
      allowed: false,
      reason: "exceeds_period_limit",
      amountMinor: 8_000,
      limitMinor: 5_000,
    });
    expect(evaluatePurchaseSpendingCap({ amountMinor: -1 })).toEqual({
      allowed: false,
      reason: "invalid_amount",
      amountMinor: -1,
    });
    expect(evaluatePurchaseSpendingCap({ amountMinor: 10.5 })).toEqual({
      allowed: false,
      reason: "invalid_amount",
      amountMinor: 10.5,
    });
  });

  it("allows purchases within both caps and reports remaining balances", () => {
    expect(
      evaluatePurchaseSpendingCap({
        amountMinor: 4_000,
        perPurchaseCapMinor: 10_000,
        periodRemainingMinor: 25_000,
      }),
    ).toEqual({
      allowed: true,
      perPurchaseRemainingMinor: 6_000,
      periodRemainingAfterMinor: 21_000,
    });
    expect(evaluatePurchaseSpendingCap({ amountMinor: 4_000 })).toEqual({ allowed: true });
  });
});
