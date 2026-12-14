import type { AppUsageTodayResult } from "@autobots/contracts";
import { APP_USAGE_TODAY, DeviceActions, MAX_APP_USAGE_APPS } from "@autobots/contracts";
import { requireOptionalNativeModule } from "expo-modules-core";
import { Platform } from "react-native";

type AutobotsAppUsageNative = {
  hasUsageAccess(): boolean;
  openUsageAccessSettings(): boolean;
  todayUsage(app: string | null, limit: number): Promise<unknown>;
};

const native =
  Platform.OS === "android"
    ? requireOptionalNativeModule<AutobotsAppUsageNative>("AutobotsAppUsage")
    : null;

/** Only an Android build with the app usage module can answer for this phone. */
export const appUsageSupported = native !== null;

export function hasUsageAccess(): boolean {
  return native?.hasUsageAccess() ?? false;
}

export function openUsageAccessSettings(): boolean {
  return native?.openUsageAccessSettings() ?? false;
}

/** Today's foreground time per app, or why it could not be read. Never an empty day for a refusal. */
export async function readTodayUsage(app: string | undefined): Promise<AppUsageTodayResult> {
  if (!native) return { status: "unavailable" };
  const parsed = DeviceActions[APP_USAGE_TODAY].result.safeParse(
    await native.todayUsage(app ?? null, MAX_APP_USAGE_APPS),
  );
  return parsed.success ? parsed.data : { status: "unavailable" };
}
