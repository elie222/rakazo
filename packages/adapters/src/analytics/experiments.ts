import { createHash } from "node:crypto";
import type { ProductAnalytics } from "@rakazo/adapter-kit";
import type { AnalyticsEvent, ExperimentCatalog } from "@rakazo/contracts";
import { EXPERIMENTS } from "@rakazo/contracts";

/** `runningKeys` is the deployment's `EXPERIMENTS` setting: comma-separated keys. Unknown keys are ignored. */
export function createExperiments<C extends ExperimentCatalog = typeof EXPERIMENTS>(
  runningKeys: string | undefined,
  catalog: C = EXPERIMENTS as ExperimentCatalog as C,
) {
  type Key = keyof C & string;
  const live = new Set(
    (runningKeys ?? "")
      .split(",")
      .map((key) => key.trim())
      .filter((key): key is Key => Object.hasOwn(catalog, key)),
  );
  /** The subject's variant; always the control unless the experiment is running. */
  function variant<K extends Key>(key: K, subjectId: string): C[K][number] {
    const variants: C[K] = catalog[key]!;
    if (!live.has(key)) return variants[0];
    // A stable split by subject: the same subject always gets the same variant.
    const bucket = createHash("sha256").update(`${key}:${subjectId}`).digest()[0]!;
    return variants[bucket % variants.length]!;
  }
  /** What to pass when capturing an event the test is judged on; nothing unless it is running. */
  function tags(key: Key, subjectId: string): Record<string, string> | undefined {
    return live.has(key) ? { [key]: variant(key, subjectId) } : undefined;
  }
  return { running: (key: Key) => live.has(key), variant, tags };
}

export type Experiments = ReturnType<typeof createExperiments<typeof EXPERIMENTS>>;

const walkthroughEvents = new Set<AnalyticsEvent["name"]>([
  "account_created",
  "screen_viewed",
  "signup_survey_answered",
  "checkout_opened",
  "subscription_started",
  "subscription_first_paid",
  "run_completed",
]);

// Judged on a routine made in the first days and on whether people come back to message.
const firstRoutineOfferEvents = new Set<AnalyticsEvent["name"]>([
  "account_created",
  "routine_created",
  "message_sent",
]);

const paywallLayoutEvents = new Set<AnalyticsEvent["name"]>([
  "screen_viewed",
  "checkout_opened",
  "subscription_started",
  "subscription_first_paid",
]);

/** Use the account assignment even when billing syncs or a worker finishes the run later. */
export function addExperimentTags(
  analytics: ProductAnalytics | undefined,
  experiments: Experiments,
): ProductAnalytics | undefined {
  const walkthrough = experiments.running("onboarding-walkthrough");
  const routineOffer = experiments.running("first-routine-offer");
  const paywallLayout = experiments.running("paywall-layout");
  if (!analytics || (!walkthrough && !routineOffer && !paywallLayout)) return analytics;
  return {
    ...analytics,
    capture(userId, event, identity, tags) {
      let extra: Record<string, string> | undefined;
      if (walkthrough && walkthroughEvents.has(event.name)) {
        extra = { ...extra, ...experiments.tags("onboarding-walkthrough", userId) };
      }
      if (routineOffer && firstRoutineOfferEvents.has(event.name)) {
        extra = { ...extra, ...experiments.tags("first-routine-offer", userId) };
      }
      if (paywallLayout && paywallLayoutEvents.has(event.name)) {
        extra = { ...extra, ...experiments.tags("paywall-layout", userId) };
      }
      analytics.capture(userId, event, identity, extra ? { ...tags, ...extra } : tags);
    },
  };
}
