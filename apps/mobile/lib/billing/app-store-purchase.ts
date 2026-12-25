import type { ByokInterval } from "@rakazo/contracts";
import { APP_STORE_OWN_KEY, APP_STORE_TOKEN_PREFIX } from "@rakazo/contracts";
import type { ProductSubscriptionIOS, Purchase } from "expo-iap";
import type { StoreOffer, StoreOffers } from "./store-purchase";

const { trial: trialIds, paid: paidIds } = APP_STORE_OWN_KEY;
export const appStoreProductIds: string[] = [...Object.values(trialIds), ...Object.values(paidIds)];

/** `trialAvailable` needs both this server and Apple to allow the owner a trial. */
export function appStoreOffer(
  products: ProductSubscriptionIOS[],
  interval: ByokInterval,
  trialAvailable: boolean,
): StoreOffer | null {
  const find = (id: string) => products.find((product) => product.id === id);
  const withTrial = trialAvailable ? find(trialIds[interval]) : undefined;
  if (withTrial?.introductoryPricePaymentModeIOS === "free-trial")
    return { productId: withTrial.id, price: withTrial.displayPrice, trial: true };
  const paid = find(paidIds[interval]);
  return paid ? { productId: paid.id, price: paid.displayPrice, trial: false } : null;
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
  const month = appStoreOffer(products, "month", eligible);
  const year = appStoreOffer(products, "year", eligible);
  return month && year ? { month, year } : null;
}

/** Names the subscription across its renewals. */
export function appStoreToken(item: Purchase): string | null {
  const id =
    ("originalTransactionIdentifierIOS" in item && item.originalTransactionIdentifierIOS) ||
    item.id;
  return id ? `${APP_STORE_TOKEN_PREFIX}${id}` : null;
}
