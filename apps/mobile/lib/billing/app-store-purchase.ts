import type { ByokInterval } from "@rakazo/contracts";
import {
  APP_STORE_OWN_KEY,
  APP_STORE_PRODUCT_IDS,
  APP_STORE_STANDARD,
  APP_STORE_TOKEN_PREFIX,
} from "@rakazo/contracts";
import type { ProductSubscriptionIOS, Purchase } from "expo-iap";
import type { StoreOffer, StoreOffers } from "./store-purchase";

export const appStoreProductIds: string[] = [...APP_STORE_PRODUCT_IDS];

type AppStoreCatalog = {
  trial: Record<ByokInterval, string>;
  paid: Record<ByokInterval, string>;
};

function appStoreOfferForCatalog(
  products: ProductSubscriptionIOS[],
  catalog: AppStoreCatalog,
  interval: ByokInterval,
  trialAvailable: boolean,
): StoreOffer | null {
  const find = (id: string) => products.find((product) => product.id === id);
  const withTrial = trialAvailable ? find(catalog.trial[interval]) : undefined;
  if (withTrial?.introductoryPricePaymentModeIOS === "free-trial")
    return { productId: withTrial.id, price: withTrial.displayPrice, trial: true };
  const paid = find(catalog.paid[interval]);
  return paid ? { productId: paid.id, price: paid.displayPrice, trial: false } : null;
}

/** `trialAvailable` needs both this server and Apple to allow the owner a trial. */
export function appStoreOffer(
  products: ProductSubscriptionIOS[],
  interval: ByokInterval,
  trialAvailable: boolean,
): StoreOffer | null {
  return (
    appStoreOfferForCatalog(products, APP_STORE_STANDARD, interval, trialAvailable) ??
    appStoreOfferForCatalog(products, APP_STORE_OWN_KEY, interval, trialAvailable)
  );
}

/** Picks unified month+year together when both exist so the paywall never mixes generations. */
export function appStoreOfferPair(
  products: ProductSubscriptionIOS[],
  trialAvailable: boolean,
): StoreOffers | null {
  for (const catalog of [APP_STORE_STANDARD, APP_STORE_OWN_KEY]) {
    const month = appStoreOfferForCatalog(products, catalog, "month", trialAvailable);
    const year = appStoreOfferForCatalog(products, catalog, "year", trialAvailable);
    if (month && year) return { month, year };
  }
  return null;
}

export async function appStoreOffers(
  iap: typeof import("expo-iap"),
  trialAvailable: boolean,
): Promise<StoreOffers | null> {
  const fetched = await iap.fetchProducts({ skus: appStoreProductIds, type: "subs" });
  const products = (fetched ?? []).filter(
    (product): product is ProductSubscriptionIOS =>
      product.platform === "ios" && product.type === "subs",
  );
  const group = products.find((product) => product.subscriptionGroupIdIOS)?.subscriptionGroupIdIOS;
  // Apple allows one trial per Apple Account, whoever's Rakazo account it was used for.
  const eligible =
    trialAvailable && Boolean(group) && (await iap.isEligibleForIntroOfferIOS(group!));
  return appStoreOfferPair(products, eligible);
}

/** Names the subscription across its renewals. */
export function appStoreToken(item: Purchase): string | null {
  const id =
    ("originalTransactionIdentifierIOS" in item && item.originalTransactionIdentifierIOS) ||
    item.id;
  return id ? `${APP_STORE_TOKEN_PREFIX}${id}` : null;
}
