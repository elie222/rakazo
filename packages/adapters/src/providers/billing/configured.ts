import {
  AppStoreBillingProvider,
  appStoreBillingConfigFromEnv,
} from "./app-store/app-store-billing.js";
import {
  GooglePlayBillingProvider,
  googlePlayBillingConfigFromEnv,
} from "./google-play/google-play-billing.js";
import { StripeBillingProvider, stripeBillingConfigFromEnv } from "./stripe/stripe-billing.js";

export function configuredBillingProviders(
  env: Parameters<typeof stripeBillingConfigFromEnv>[0] &
    Parameters<typeof googlePlayBillingConfigFromEnv>[0] &
    Parameters<typeof appStoreBillingConfigFromEnv>[0],
) {
  const play = googlePlayBillingConfigFromEnv(env);
  const appStore = appStoreBillingConfigFromEnv(env);
  const web = stripeBillingConfigFromEnv(env);
  return {
    stores: [
      ...(play ? [new GooglePlayBillingProvider(play)] : []),
      ...(appStore ? [new AppStoreBillingProvider(appStore)] : []),
    ],
    web: web && new StripeBillingProvider(web),
  };
}
