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

const surveyOrderEvents = new Set<AnalyticsEvent["name"]>([
  "account_created",
  "screen_viewed",
  "signup_survey_answered",
  "checkout_opened",
  "subscription_started",
  "subscription_first_paid",
  "run_completed",
]);

// Only trial_model_picker_assigned enrolls a subject. Join outcomes to it by person and time.
const trialModelPickerEvents = new Set<AnalyticsEvent["name"]>([
  "trial_model_picker_assigned",
  "model_connected",
  "message_sent",
  "run_completed",
  "tool_connected",
  "trial_ended",
  "subscription_first_paid",
  "model_connect_started",
  "model_connect_code_issued",
  "model_connect_page_opened",
  "model_connect_ended",
  "model_connect_failed",
]);

// Judged on a routine made in the first days and on whether people come back to message.
const firstRoutineOfferEvents = new Set<AnalyticsEvent["name"]>([
  "account_created",
  "routine_created",
  "message_sent",
]);

/** Use the account assignment even when billing syncs or a worker finishes the run later. */
export function addExperimentTags(
  analytics: ProductAnalytics | undefined,
  experiments: Experiments,
): ProductAnalytics | undefined {
  const surveyOrder = experiments.running("signup-survey-order");
  const walkthrough = experiments.running("onboarding-walkthrough");
  const replyMode = experiments.running("first-bot-reply-mode");
  const trialModelPicker = experiments.running("trial-model-picker");
  const routineOffer = experiments.running("first-routine-offer");
  if (
    !analytics ||
    (!surveyOrder && !walkthrough && !replyMode && !trialModelPicker && !routineOffer)
  )
    return analytics;
  return {
    ...analytics,
    capture(userId, event, identity, tags) {
      let extra: Record<string, string> | undefined;
      if (surveyOrder) {
        // Outcomes join to this signup cohort. Accounts outside it are never enrolled by an outcome.
        const eligibleSignup =
          event.name !== "account_created" ||
          event.surface === "web" ||
          event.surface === "desktop";
        if (eligibleSignup && surveyOrderEvents.has(event.name)) {
          extra = { ...extra, ...experiments.tags("signup-survey-order", userId) };
        }
      }
      if (walkthrough && surveyOrderEvents.has(event.name)) {
        extra = { ...extra, ...experiments.tags("onboarding-walkthrough", userId) };
      }
      if (replyMode && (event.name === "account_created" || event.name === "message_sent")) {
        extra = { ...extra, ...experiments.tags("first-bot-reply-mode", userId) };
      }
      if (trialModelPicker && trialModelPickerEvents.has(event.name)) {
        extra = { ...extra, ...experiments.tags("trial-model-picker", userId) };
      }
      if (routineOffer && firstRoutineOfferEvents.has(event.name)) {
        extra = { ...extra, ...experiments.tags("first-routine-offer", userId) };
      }
      analytics.capture(userId, event, identity, extra ? { ...tags, ...extra } : tags);
    },
  };
}
