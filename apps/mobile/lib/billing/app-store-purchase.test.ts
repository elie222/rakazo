import type { ProductSubscriptionIOS } from "expo-iap";
import { expect, it } from "vitest";
import { appStoreOffer } from "./app-store-purchase";

function product(id: string, paymentMode: "free-trial" | "empty") {
  return {
    id,
    displayPrice: "€15",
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
