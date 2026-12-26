import type { ProductSubscriptionIOS } from "expo-iap";
import { expect, it } from "vitest";
import { appStoreOffer, appStoreOfferPair } from "./app-store-purchase";

function product(id: string, paymentMode: "free-trial" | "empty", displayPrice = "€15") {
  return {
    id,
    displayPrice,
    introductoryPricePaymentModeIOS: paymentMode,
  } as ProductSubscriptionIOS;
}

it("sells the product without a trial to owners who cannot have one", () => {
  const products = [
    product("own_key_monthly", "free-trial"),
    product("own_key_monthly_paid", "empty"),
  ];
  expect(appStoreOffer(products, "month", true)).toEqual({
    productId: "own_key_monthly",
    price: "€15",
    trial: true,
  });
  expect(appStoreOffer(products, "month", false)).toEqual({
    productId: "own_key_monthly_paid",
    price: "€15",
    trial: false,
  });
  expect(appStoreOffer(products, "year", true)).toBeNull();
});

it("prefers unified products when both intervals exist and falls back to legacy otherwise", () => {
  const legacy = [
    product("own_key_monthly_paid", "empty", "$15"),
    product("own_key_yearly_paid", "empty", "$144"),
  ];
  const partialUnified = [...legacy, product("standard_monthly_paid", "empty", "$20")];
  const fullUnified = [...partialUnified, product("standard_yearly_paid", "empty", "$192")];

  expect(appStoreOfferPair(partialUnified, false)).toEqual({
    month: { productId: "own_key_monthly_paid", price: "$15", trial: false },
    year: { productId: "own_key_yearly_paid", price: "$144", trial: false },
  });
  expect(appStoreOfferPair(fullUnified, false)).toEqual({
    month: { productId: "standard_monthly_paid", price: "$20", trial: false },
    year: { productId: "standard_yearly_paid", price: "$192", trial: false },
  });
});
