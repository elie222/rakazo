/** Each experiment's variants; the first is the control. */
export type ExperimentCatalog = Readonly<Record<string, readonly [string, ...string[]]>>;

/**
 * Every A/B test, by key, with its variants. The first variant is the control, and what everyone
 * sees when the test is not running. To add a test: list it here, read its variant on the API with
 * `experiments.variant(key, subjectId)`, and pass `experiments.tags(...)` when capturing the events
 * the test should be judged on. A deployment runs it by listing the key in `EXPERIMENTS`.
 */
export const EXPERIMENTS = {
  "first-bot-reply-mode": ["chat", "messages"],
  "signup-survey-order": ["payment-first", "survey-first"],
  "trial-model-picker": ["quick", "classic"],
  "onboarding-walkthrough": ["classic", "walkthrough"],
  "first-routine-offer": ["control", "offer"],
} as const satisfies ExperimentCatalog;
