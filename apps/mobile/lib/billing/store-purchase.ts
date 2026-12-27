import type { BillingStatus, ByokInterval } from "@rakazo/contracts";
import type { Purchase } from "expo-iap";
import { Platform } from "react-native";
import type { SaveSend } from "../query/query";
import { appStoreOffers, appStoreProductIds, appStoreToken } from "./app-store-purchase";
import { playImmediateOfferForBilling, playOffers, playProductIds } from "./play-purchase";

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

/**
 * Offer that ends a store-managed free trial immediately and charges full price today.
 * Supported on Google Play via separate no-trial base plans; App Store returns null until
 * a higher-ranked no-trial SKU is added after review.
 */
export async function storeEndTrialOffer(interval: ByokInterval): Promise<StoreOffer | null> {
  if (Platform.OS !== "android") return null;
  const iap = await storeLibrary();
  if (!iap || !(await iap.initConnection())) return null;
  return playImmediateOfferForBilling(iap, interval);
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

async function runPurchaseSheet(
  iap: typeof import("expo-iap"),
  productId: string,
  send: SaveSend,
  request: Parameters<typeof iap.requestPurchase>[0],
  replacedToken?: string,
): Promise<BillingStatus | null> {
  const listeners: { remove(): void }[] = [];
  const matches = (p: Purchase | null | undefined): p is Purchase =>
    Boolean(
      p && p.productId === productId && (!replacedToken || p.purchaseToken !== replacedToken),
    );
  try {
    const item = await new Promise<Purchase>((resolve, reject) => {
      listeners.push(
        iap.purchaseUpdatedListener((p) => {
          if (matches(p)) resolve(p);
        }),
        iap.purchaseErrorListener(reject),
      );
      void iap.requestPurchase(request).then((result) => {
        const first = Array.isArray(result) ? result[0] : result;
        if (matches(first)) resolve(first);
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
  return runPurchaseSheet(iap, productId, send, {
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
  });
}

/**
 * Replaces an active Android Google Play trial with a no-trial base plan using CHARGE_FULL_PRICE
 * so billing begins immediately; null when the buyer closes the sheet.
 */
export async function endStoreTrial(
  offer: StoreOffer,
  send: SaveSend,
): Promise<BillingStatus | null> {
  if (Platform.OS !== "android" || !offer.offerToken) return null;
  const iap = await storeLibrary();
  if (!iap || !(await iap.initConnection())) return null;
  const owned = await ownedPurchase();
  if (!owned?.purchaseToken) throw new Error("No active Google Play subscription on this device.");
  const { accountId } = await send("billing/startStorePurchase", {
    replacePurchaseToken: owned.purchaseToken,
  });
  return runPurchaseSheet(
    iap,
    offer.productId,
    send,
    {
      type: "subs",
      request: {
        google: {
          skus: [offer.productId],
          obfuscatedAccountId: accountId,
          purchaseToken: owned.purchaseToken,
          subscriptionOffers: [{ sku: offer.productId, offerToken: offer.offerToken }],
          subscriptionProductReplacementParams: {
            oldProductId: offer.productId,
            replacementMode: "charge-full-price",
          },
        },
      },
    },
    owned.purchaseToken,
  );
}
