import type { BillingStatus, ByokInterval } from "@rakazo/contracts";
import type { Purchase } from "expo-iap";
import { Platform } from "react-native";
import type { SaveSend } from "../query/query";
import { appStoreOffers, appStoreProductIds, appStoreToken } from "./app-store-purchase";
import { playOffers, playProductIds } from "./play-purchase";

export interface StoreOffer {
  productId: string;
  /** Google Play's token for the base plan and trial picked. */
  offerToken?: string;
  price: string;
  trial: boolean;
}
export type StoreOffers = Record<ByokInterval, StoreOffer>;

/** The purchase library, or null in a build made before this platform sold plans. */
export async function storeLibrary() {
  const { requireOptionalNativeModule } = await import("expo-modules-core");
  return requireOptionalNativeModule("ExpoIap") ? import("expo-iap") : null;
}

export async function storeOffers(trialAvailable: boolean): Promise<StoreOffers | null> {
  const iap = await storeLibrary();
  if (!iap || !(await iap.initConnection())) return null;
  return Platform.OS === "ios"
    ? appStoreOffers(iap, trialAvailable)
    : playOffers(iap, trialAvailable);
}

function purchaseToken(item: Purchase) {
  return Platform.OS === "ios" ? appStoreToken(item) : item.purchaseToken;
}

/** Records the store's purchase on the server, which grants the plan. */
async function verify(item: Purchase, send: SaveSend) {
  const token = purchaseToken(item);
  // Pending tokens go too. The server holds checkout until the store confirms or cancels.
  if (!token || (item.purchaseState !== "purchased" && item.purchaseState !== "pending"))
    return null;
  const status = await send("billing/verifyStorePurchase", { purchaseToken: token });
  if (Platform.OS === "ios") {
    // Left unfinished until the server has it, so an interrupted purchase is delivered again.
    const iap = await import("expo-iap");
    await iap.finishTransaction({ purchase: item, isConsumable: false });
  }
  return status;
}

async function ownedPurchase() {
  const productIds = Platform.OS === "ios" ? appStoreProductIds : playProductIds;
  const iap = await import("expo-iap");
  return (await iap.getAvailablePurchases()).find((p) => productIds.includes(p.productId));
}

/** Picks up a plan this store account already pays for; null when it holds none. */
export async function restoreStorePlan(send: SaveSend) {
  const iap = await import("expo-iap");
  await iap.restorePurchases();
  const owned = await ownedPurchase();
  return owned ? verify(owned, send) : null;
}

/** Buys the plan in the store's own sheet; null when the buyer closes it. */
export async function buyStorePlan(
  offer: StoreOffer,
  send: SaveSend,
): Promise<BillingStatus | null> {
  const iap = await import("expo-iap");
  const { productId, offerToken } = offer;
  const owned = await ownedPurchase();
  if (owned) return verify(owned, send);
  const { accountId } = await send("billing/startStorePurchase", undefined);
  const listeners: { remove(): void }[] = [];
  try {
    const item = await new Promise<Purchase>((resolve, reject) => {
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
            apple: { sku: productId, appAccountToken: accountId },
            ...(offerToken && {
              google: {
                skus: [productId],
                obfuscatedAccountId: accountId,
                subscriptionOffers: [{ sku: productId, offerToken }],
              },
            }),
          },
        })
        .then((result) => {
          const first = Array.isArray(result) ? result[0] : result;
          if (first?.productId === productId) resolve(first);
        }, reject);
    });
    return await verify(item, send);
  } catch (error) {
    if (iap.isUserCancelledError(error)) {
      await send("billing/abandonStorePurchase", undefined);
      return null;
    }
    throw error;
  } finally {
    for (const listener of listeners) listener.remove();
  }
}
