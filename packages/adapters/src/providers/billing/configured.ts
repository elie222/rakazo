import {
  GooglePlayBillingProvider,
  googlePlayBillingConfigFromEnv,
} from "./google-play/google-play-billing.js";
import { StripeBillingProvider, stripeBillingConfigFromEnv } from "./stripe/stripe-billing.js";

export function configuredBillingProviders(
  env: Parameters<typeof stripeBillingConfigFromEnv>[0] &
    Parameters<typeof googlePlayBillingConfigFromEnv>[0],
) {
  const store = googlePlayBillingConfigFromEnv(env);
  const web = stripeBillingConfigFromEnv(env);
  return {
    store: store && new GooglePlayBillingProvider(store),
    web: web && new StripeBillingProvider(web),
  };
}
