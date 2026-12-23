import type { SubscriptionOffer } from "expo-iap";
import { expect, it } from "vitest";
import { playOffer } from "./play-purchase";

it("uses the local recurring price and only picks the seven-day trial for eligible owners", () => {
  const renewal = {
    billingPeriod: "P1M",
    formattedPrice: "€15",
    priceAmountMicros: "15000000",
    recurrenceMode: 1,
    billingCycleCount: 0,
    priceCurrencyCode: "EUR",
  };
  const base: SubscriptionOffer = {
    basePlanIdAndroid: "monthly",
    id: "monthly",
    price: 15,
    displayPrice: "€15",
    type: "promotional",
    offerTokenAndroid: "standard",
    pricingPhasesAndroid: { pricingPhaseList: [renewal] },
  };
  const trial = {
    ...base,
    id: "trial",
    offerTokenAndroid: "intro",
    pricingPhasesAndroid: {
      pricingPhaseList: [
        { ...renewal, billingPeriod: "P7D", priceAmountMicros: "0", formattedPrice: "€0" },
        renewal,
      ],
    },
  };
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
