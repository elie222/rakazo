import type { SubscriptionOffer } from "expo-iap";
import { expect, it } from "vitest";
import { playImmediateOffer, playOffer, playOfferPair } from "./play-purchase";

function makeOffer(
  basePlanId: string,
  billingPeriod: "P1M" | "P1Y",
  formattedPrice: string,
  offerToken: string,
  trial = false,
): SubscriptionOffer {
  const renewal = {
    billingPeriod,
    formattedPrice,
    priceAmountMicros: "15000000",
    recurrenceMode: 1,
    billingCycleCount: 0,
    priceCurrencyCode: "EUR",
  };
  return {
    basePlanIdAndroid: basePlanId,
    id: trial ? "trial" : basePlanId,
    price: 15,
    displayPrice: formattedPrice,
    type: "promotional",
    offerTokenAndroid: offerToken,
    pricingPhasesAndroid: {
      pricingPhaseList: trial
        ? [
            { ...renewal, billingPeriod: "P7D", priceAmountMicros: "0", formattedPrice: "€0" },
            renewal,
          ]
        : [renewal],
    },
  };
}

it("uses the local recurring price and only picks the seven-day trial for eligible owners", () => {
  const base = makeOffer("monthly", "P1M", "€15", "standard");
  const trial = makeOffer("monthly", "P1M", "€15", "intro", true);
  expect(playOffer([base, trial], "month", true)).toEqual({
    price: "€15",
    productId: "own_key",
    offerToken: "intro",
    trial: true,
  });
  expect(playOffer([trial, base], "month", false)?.offerToken).toBe("standard");
  expect(playOffer([trial], "month", false)).toBeNull();
  expect(playOffer([base], "year", true)).toBeNull();
});

it("prefers unified base plans when both intervals exist and falls back to legacy otherwise", () => {
  const legacyMonth = makeOffer("monthly", "P1M", "$15", "legacy-m");
  const legacyYear = makeOffer("yearly", "P1Y", "$144", "legacy-y");
  const unifiedMonth = makeOffer("standard-monthly", "P1M", "$20", "unified-m");
  const unifiedYear = makeOffer("standard-yearly", "P1Y", "$192", "unified-y");

  // Partial unified rollout falls back to the complete legacy pair so generations are never mixed.
  expect(playOfferPair([legacyMonth, legacyYear, unifiedMonth], false)).toEqual({
    month: { productId: "own_key", offerToken: "legacy-m", price: "$15", trial: false },
    year: { productId: "own_key", offerToken: "legacy-y", price: "$144", trial: false },
  });
  expect(playOfferPair([legacyMonth, legacyYear, unifiedMonth, unifiedYear], false)).toEqual({
    month: { productId: "own_key", offerToken: "unified-m", price: "$20", trial: false },
    year: { productId: "own_key", offerToken: "unified-y", price: "$192", trial: false },
  });
});

it("picks no-trial immediate base plans for ending an active Play trial early", () => {
  const unifiedTrial = makeOffer("standard-monthly", "P1M", "$20", "trial-m", true);
  const nowMonth = makeOffer("standard-monthly-now", "P1M", "$20", "now-m");
  const nowYear = makeOffer("standard-yearly-now", "P1Y", "$192", "now-y");

  expect(playImmediateOffer([unifiedTrial, nowMonth, nowYear], "month")).toEqual({
    productId: "own_key",
    offerToken: "now-m",
    price: "$20",
    trial: false,
  });
  expect(playImmediateOffer([unifiedTrial, nowMonth, nowYear], "year")).toEqual({
    productId: "own_key",
    offerToken: "now-y",
    price: "$192",
    trial: false,
  });
  expect(playImmediateOffer([unifiedTrial], "month")).toBeNull();
});
