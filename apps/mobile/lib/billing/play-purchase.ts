import type { ByokInterval } from "@rakazo/contracts";
import { GOOGLE_PLAY_OWN_KEY } from "@rakazo/contracts";
import type { SubscriptionOffer } from "expo-iap";
import { androidInstallSource } from "../platform/install-source";
import type { SaveSend } from "../query/query";

const { productId, basePlans, trialOfferId } = GOOGLE_PLAY_OWN_KEY;

export function playOffer(
  offers: SubscriptionOffer[],
  interval: ByokInterval,
  trialAvailable: boolean,
) {
  const period = interval === "month" ? "P1M" : "P1Y";
  const matches = offers.filter(
    (o) => o.basePlanIdAndroid === basePlans[interval] && o.offerTokenAndroid,
  );
  let base = null;
  for (const offer of matches) {
    const phases = offer.pricingPhasesAndroid?.pricingPhaseList;
    const price = phases?.at(-1);
    if (
      !phases ||
      !price ||
      price.billingPeriod !== period ||
      !price.formattedPrice ||
      price.recurrenceMode !== 1 ||
      !(Number(price.priceAmountMicros) > 0)
    )
      continue;
    if (phases.length === 1)
      base = { token: offer.offerTokenAndroid!, price: price.formattedPrice, trial: false };
    if (
      trialAvailable &&
      offer.id === trialOfferId &&
      phases.length === 2 &&
      phases[0]?.priceAmountMicros === "0" &&
      ["P7D", "P1W"].includes(phases[0].billingPeriod)
    )
      return { token: offer.offerTokenAndroid!, price: price.formattedPrice, trial: true };
  }
  return base;
}

export async function playOffers(trialAvailable: boolean) {
  if ((await androidInstallSource()) !== "play") return null;
  const { requireOptionalNativeModule } = await import("expo-modules-core");
  if (!requireOptionalNativeModule("ExpoIap")) return null;
  const iap = await import("expo-iap");
  if (!(await iap.initConnection())) return null;
  const products = await iap.fetchProducts({ skus: [productId], type: "subs" });
  const product = products?.find((p) => p.id === productId && p.platform === "android");
  const offers = product?.subscriptionOffers ?? [];
  const month = playOffer(offers, "month", trialAvailable);
  const year = playOffer(offers, "year", trialAvailable);
  return month && year ? { month, year } : null;
}

export async function buyPlayPlan(offerToken: string, send: SaveSend) {
  const iap = await import("expo-iap");
  const owned = (await iap.getAvailablePurchases()).find((p) => p.productId === productId);
  // Send pending tokens too. The server holds checkout until Play confirms or cancels.
  function verify(item: import("expo-iap").Purchase) {
    if (
      !item.purchaseToken ||
      (item.purchaseState !== "purchased" && item.purchaseState !== "pending")
    )
      return null;
    return send("billing/verifyStorePurchase", { purchaseToken: item.purchaseToken });
  }
  if (owned) return verify(owned);
  const { accountId } = await send("billing/startStorePurchase", undefined);
  const listeners: { remove(): void }[] = [];
  try {
    const item = await new Promise<import("expo-iap").Purchase>((resolve, reject) => {
      listeners.push(
        iap.purchaseUpdatedListener((p) => {
          if (p.productId === productId) resolve(p);
        }),
        iap.purchaseErrorListener(reject),
      );
      void iap
        .requestPurchase({
          type: "subs",
          request: {
            google: {
              skus: [productId],
              obfuscatedAccountId: accountId,
              subscriptionOffers: [{ sku: productId, offerToken }],
            },
          },
        })
        .then((result) => {
          const first = Array.isArray(result) ? result[0] : result;
          if (first?.productId === productId) resolve(first);
        }, reject);
    });
    return await verify(item);
  } catch (error) {
    if (iap.isUserCancelledError(error)) return null;
    throw error;
  } finally {
    for (const listener of listeners) listener.remove();
  }
}
