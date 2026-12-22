/** The own-key plan as sold through the App Store. App Store Connect products must use these ids. */
export const APP_STORE_OWN_KEY = {
  /** Each carries a one-week free introductory offer. */
  trial: { month: "own_key_monthly", year: "own_key_yearly" },
  /** The same plans for owners who already had a trial: Apple would give its own offer regardless. */
  paid: { month: "own_key_monthly_paid", year: "own_key_yearly_paid" },
} as const;

/** Tells an App Store purchase apart from a Google Play token wherever either is stored. */
export const APP_STORE_TOKEN_PREFIX = "app-store:";

export const APP_STORE_SUBSCRIPTIONS_URL = "https://apps.apple.com/account/subscriptions";
