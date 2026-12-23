/** The own-key plan as sold through Google Play. Play Console products must use these ids. */
export const GOOGLE_PLAY_OWN_KEY = {
  productId: "own_key",
  basePlans: { month: "monthly", year: "yearly" },
  /** A free trial on each base plan, for new customers only. */
  trialOfferId: "trial",
} as const;

export const GOOGLE_PLAY_SUBSCRIPTIONS_URL = "https://play.google.com/store/account/subscriptions";

/** Google Play's own page for managing the app's subscription. */
export function googlePlaySubscriptionsUrl(packageName: string): string {
  const query = new URLSearchParams({ sku: GOOGLE_PLAY_OWN_KEY.productId, package: packageName });
  return `${GOOGLE_PLAY_SUBSCRIPTIONS_URL}?${query}`;
}
