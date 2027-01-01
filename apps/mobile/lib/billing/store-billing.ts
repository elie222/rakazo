import type { BillingStatus } from "@rakazo/contracts";
import { paymentOverdue } from "@rakazo/contracts";
import { useQuery } from "@tanstack/react-query";
import { Platform } from "react-native";
import { queryClient } from "../query/query";
import { storeLibrary } from "./store-purchase";

/** Extras outside the plan picker, such as one-time top-ups and computer upgrades. */
export function useWebCheckout(): boolean | undefined {
  const ios = Platform.OS === "ios";
  const storefront = useQuery(
    {
      queryKey: ["web-checkout"],
      queryFn: async () => {
        const iap = await storeLibrary();
        // Builds made before in-app purchases have no other way to pay.
        return !iap || ((await iap.initConnection()) && (await iap.getStorefront()) === "USA");
      },
      enabled: ios,
    },
    queryClient,
  );
  if (!ios) return Platform.OS !== "android";
  return storefront.isError ? false : storefront.data;
}

export function offersStorePlan(status: BillingStatus | null): boolean {
  return Boolean(
    (Platform.OS === "ios" ? status?.appStoreBilling : status?.storeBilling === "google-play") &&
      status?.canManage &&
      !status.storeManaged &&
      !paymentOverdue(status),
  );
}
