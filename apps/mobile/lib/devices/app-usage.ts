import type { AppUsageTodayResult } from "@rakazo/contracts";
import {
  APP_USAGE_TODAY,
  AppUsageAccess,
  DeviceActions,
  MAX_APP_USAGE_APPS,
} from "@rakazo/contracts";
import { requireOptionalNativeModule } from "expo-modules-core";
import { Platform } from "react-native";
import { z } from "zod";

type RakazoAppUsageNative = {
  usageVersion?(): number | null;
  hasUsageAccess(): boolean;
  openUsageAccessSettings(): boolean;
  todayUsage(app: string | null, limit: number): Promise<unknown>;
  todayUsageWithAccess?(
    app: string | null,
    limit: number,
  ): Promise<{ result: unknown; appUsageAccess?: unknown }>;
};

const native =
  Platform.OS === "android"
    ? requireOptionalNativeModule<RakazoAppUsageNative>("RakazoAppUsage")
    : null;

/** Only an Android build with the app usage module can answer for this phone. */
export const appUsageSupported = native !== null;

/** Older native builds have no probe. Never claim the JS catalog version on their behalf. */
export function observeUsageSupport() {
  const version = native?.usageVersion?.();
  if (version === null) return "unknown";
  if (version === DeviceActions[APP_USAGE_TODAY].version) return "supported";
}

export function hasUsageAccess(): boolean {
  return native?.hasUsageAccess() ?? false;
}

export function openUsageAccessSettings(): boolean {
  return native?.openUsageAccessSettings() ?? false;
}

function usageResult(raw: unknown): AppUsageTodayResult {
  const parsed = DeviceActions[APP_USAGE_TODAY].result.safeParse(raw);
  return parsed.success ? parsed.data : { status: "unavailable" };
}

/** Today's foreground time per app, or why it could not be read. Never an empty day for a refusal. */
export async function readTodayUsage(app: string | undefined): Promise<AppUsageTodayResult> {
  if (!native) return { status: "unavailable" };
  return usageResult(await native.todayUsage(app ?? null, MAX_APP_USAGE_APPS));
}

const nativeUsageAccess = AppUsageAccess.extend({
  // Invalid dates serialize to null, so only the optional observation is discarded.
  observedAt: z.preprocess(
    (value) =>
      typeof value === "number" && Number.isSafeInteger(value) ? new Date(value).toJSON() : value,
    AppUsageAccess.shape.observedAt,
  ),
});

/** Only the absence of the extension permits using the original reader. */
export async function readUsageWithAccess(app: string | undefined) {
  if (typeof native?.todayUsageWithAccess !== "function") return;
  const reading = await native.todayUsageWithAccess(app ?? null, MAX_APP_USAGE_APPS);
  const result = usageResult(reading.result);
  const access = nativeUsageAccess.safeParse(reading.appUsageAccess);
  if (!access.success || result.status === "unavailable") return { result };
  return { result, appUsageAccess: access.data };
}
