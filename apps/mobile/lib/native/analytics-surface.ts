import type {
  AnalyticsOnboardingChecklistAction,
  OnboardingChecklistStepId,
  StarterCreditRecoveryInput,
} from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import { Platform } from "react-native";
import { rpc } from "../api/api";
import { analyticsAppVersion } from "../platform/app-version";

/** Which app this is, as measurement names it. */
function analyticsSurface(): "ios" | "android" | undefined {
  return Platform.OS === "ios" || Platform.OS === "android" ? Platform.OS : undefined;
}

/** The app and its version, sent with a try at connecting a model. */
export function analyticsClient(): {
  surface?: "ios" | "android";
  appVersion?: string;
} {
  const surface = analyticsSurface();
  if (!surface) return {};
  const appVersion = analyticsAppVersion();
  return { surface, ...(appVersion ? { appVersion } : {}) };
}

export async function reportStarterCreditRecovery(input: StarterCreditRecoveryInput) {
  return rpc("analytics/starterCreditRecovery", input, { skipSpaceAuthRecovery: true });
}

/** Report a getting-started checklist interaction without blocking the UI. */
export function trackOnboardingChecklist(
  action: AnalyticsOnboardingChecklistAction,
  step?: OnboardingChecklistStepId,
): void {
  const surface = analyticsSurface();
  if (!surface) return;
  void bestEffort(
    "track onboarding checklist",
    Promise.resolve().then(() =>
      rpc(
        "analytics/onboardingChecklist",
        { action, ...(step ? { step } : {}), surface },
        { skipSpaceAuthRecovery: true },
      ),
    ),
  );
}
