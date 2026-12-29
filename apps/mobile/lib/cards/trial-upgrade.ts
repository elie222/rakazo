import type { BillingStatus } from "@rakazo/contracts";
import type { StoreOffer } from "../billing/store-purchase";

type MobileTrialUpgradeMode =
  | "active"
  | "web_end_trial"
  | "play_end_trial"
  | "ios_store_wait"
  | "owner_required"
  | "info_only";

/** Decides what action (if any) the inline trial-upgrade chat card offers on mobile. */
export function mobileTrialUpgradeMode(input: {
  platform: "ios" | "android" | string;
  readOnly: boolean;
  webCheckout: boolean | undefined;
  status:
    | (Pick<BillingStatus, "state" | "canManage"> &
        Partial<Pick<BillingStatus, "storeManaged" | "cancelAtPeriodEnd">>)
    | null;
  storeOffer: StoreOffer | null;
}): MobileTrialUpgradeMode {
  const { platform, readOnly, webCheckout, status, storeOffer } = input;
  if (!status) return "info_only";
  if (status.state === "active") return "active";
  if (status.state !== "trialing" || status.cancelAtPeriodEnd) return "info_only";
  if (!status.canManage) return "owner_required";
  if (readOnly) return "info_only";
  if (status.storeManaged) {
    if (platform === "android") return storeOffer ? "play_end_trial" : "info_only";
    if (platform === "ios") return "ios_store_wait";
    return "info_only";
  }
  return webCheckout === true ? "web_end_trial" : "info_only";
}
