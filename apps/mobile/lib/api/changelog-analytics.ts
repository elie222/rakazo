import type { AnalyticsChangelogAction } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import { Platform } from "react-native";
import { rpc } from "./api";

export function reportChangelogAnalytics(entryId: string, action: AnalyticsChangelogAction) {
  const surface = Platform.OS === "android" ? "android" : "ios";
  void bestEffort(
    "report product changelog analytics",
    rpc("analytics/changelog", { entryId, action, surface }, { skipSpaceAuthRecovery: true }),
  );
}
