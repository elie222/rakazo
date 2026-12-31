import { z } from "zod";
import {
  BILLING_CANCELLATION_REASONS,
  ByokIntervalSchema,
  ByokTierSchema,
} from "../billing/billing.js";
import { RUN_ERROR_KINDS, RunTriggerSchema } from "../runs/runs.js";
import {
  SIGNUP_SURVEY_REASON_MAX,
  SIGNUP_SURVEY_SOURCE_MAX,
  SIGNUP_SURVEY_TEAM_SIZES,
  SIGNUP_SURVEY_USES,
} from "./me.js";
import { OnboardingChecklistStepIdSchema } from "./onboarding-checklist.js";
import { SignupAttribution } from "./signup-attribution.js";

// Explicitly validated fields only: this is also the final allowlist at the external boundary.
export const AnalyticsScreen = z.enum([
  "home",
  "chat",
  "onboarding",
  "settings",
  "integrations",
  "skills",
  "templates",
  "import",
  "mcp",
  "artifacts",
  "board",
  "computer",
  "search",
  "bot_profile",
  "routine",
  "new_bot",
  "plan_intro",
  "plans",
]);
export const AnalyticsSurface = z.enum(["web", "desktop", "ios", "android"]);
/** The app's store version, plus `+` and the short id of the over-the-air update it runs. */
export const AnalyticsAppVersion = z
  .string()
  .max(40)
  .regex(/^\d+(\.\d+){0,3}(-(alpha|beta|rc)\.\d+)?(\+[0-9a-f]{8})?$/);
export const AnalyticsOS = z.enum(["windows", "macos", "linux", "ios", "android", "chromeos"]);
export const DesktopSsoEvent = z.enum([
  "desktop_sso_started",
  "desktop_sso_callback_received",
  "desktop_sso_completed",
  "desktop_sso_timed_out",
  "desktop_sso_cancelled",
  "desktop_sso_setup_failed",
  "desktop_sso_rate_limited",
  "desktop_sso_account_not_linked",
  "desktop_sso_handoff_failed",
  "desktop_sso_return_failed",
  "desktop_sso_invalid_code",
  "desktop_sso_return_ambiguous",
]);
export type DesktopSsoEvent = z.infer<typeof DesktopSsoEvent>;
// Only relative times and fixed categories. No microphone data, words or call identifiers.
const voiceMs = z.number().int().min(0).max(86_400_000);
export const VoiceTiming = z
  .object({
    mode: z.enum(["live", "regular", "fallback", "live_turn"]),
    outcome: z.enum([
      "ended",
      "error",
      "no_audio",
      "consent_blocked",
      "startup_failed",
      "playing",
      "ducked",
      "superseded",
    ]),
    provider: z.enum(["google", "openai", "other"]).optional(),
    elapsedMs: voiceMs,
    connectMs: voiceMs.optional(),
    micStartMs: voiceMs.optional(),
    micReadyMs: voiceMs.optional(),
    readyMs: voiceMs.optional(),
    firstFrameMs: voiceMs.optional(),
    firstUploadMs: voiceMs.optional(),
    firstTranscriptMs: voiceMs.optional(),
    firstAudioReceivedMs: voiceMs.optional(),
    replyReadyMs: voiceMs.optional(),
    playbackStartMs: voiceMs.optional(),
  })
  .strict();
export type VoiceTiming = z.infer<typeof VoiceTiming>;
export const DesktopCheckoutInput = z
  .object({
    step: z.enum(["created", "opened", "failed", "unconfirmed", "reopened", "copied", "returned"]),
  })
  .strict();
export const AnalyticsVoiceTimingInput = VoiceTiming.extend({ surface: AnalyticsSurface });

export const AnalyticsScreenInput = z
  .object({
    screen: AnalyticsScreen,
    surface: AnalyticsSurface,
  })
  .strict();
export const AnalyticsChangelogAction = z.enum([
  "viewed",
  "opened_details",
  "cta_clicked",
  "read_more_clicked",
  "dismissed",
]);
export type AnalyticsChangelogAction = z.infer<typeof AnalyticsChangelogAction>;
export const AnalyticsChangelogInput = z
  .object({
    entryId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,119}$/),
    action: AnalyticsChangelogAction,
    surface: AnalyticsSurface,
  })
  .strict();
export const AnalyticsOnboardingChecklistAction = z.enum([
  "viewed",
  "step_clicked",
  "collapsed",
  "expanded",
  "dismissed",
]);
export type AnalyticsOnboardingChecklistAction = z.infer<typeof AnalyticsOnboardingChecklistAction>;
export const AnalyticsOnboardingChecklistInput = z
  .object({
    action: AnalyticsOnboardingChecklistAction,
    step: OnboardingChecklistStepIdSchema.optional(),
    surface: AnalyticsSurface,
  })
  .strict();
const AnalyticsBotCreateOrigin = z.enum(["custom", "template", "duplicate", "import"]);
/** Where a routine was made: the routines page, a bot, or the first bot in its first days. */
const AnalyticsRoutineOrigin = z.enum(["page", "bot", "first_bot"]);
const AnalyticsRoutineTriggerKind = z.enum([
  "schedule",
  "webhook",
  "github",
  "email",
  "watch",
  "message",
  "manual",
]);
export const AnalyticsBotSetting = z.enum([
  "name",
  "description",
  "instructions",
  "avatar",
  "notifications",
  "memory",
  "voice",
  "auto_speak",
  "model",
  "thinking",
  "computer",
  "team_chat",
  "cross_space",
  "daily_check_ins",
  "fleet_management",
  "reply_mode",
  "tools",
]);
export const AnalyticsTrigger = RunTriggerSchema;
/** A coarse failure class; "other" covers everything without a known kind. Never the error text. */
export const AnalyticsErrorKind = z.enum([...RUN_ERROR_KINDS, "other"]);
export const AnalyticsModelConnectMethod = z.enum(["api_key", "oauth", "credits", "compatible"]);
const modelConnect = {
  method: AnalyticsModelConnectMethod,
  // A model catalog provider id, checked against the fixed catalog by the caller.
  provider: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,63}$/)
    .optional(),
  /** Absent only where no app is involved, such as a payment that lands later. */
  surface: AnalyticsSurface.optional(),
  /** Which of this person's tries at connecting a model this is, counted from one. */
  attempt: z.number().int().positive().optional(),
};
export const StarterCreditFailure = z
  .object({
    ...modelConnect,
    attempt: z.number().int().positive(),
    surface: AnalyticsSurface,
    errorKind: AnalyticsErrorKind,
  })
  .strict();
export const StarterCreditRecoveryInput = z.discriminatedUnion("step", [
  z.object({ step: z.literal("shown"), surface: AnalyticsSurface }).strict(),
  z.object({ step: z.literal("clicked"), attempt: z.number().int().positive() }).strict(),
]);
export type StarterCreditRecoveryInput = z.infer<typeof StarterCreditRecoveryInput>;

/** A code typed on the provider's page, or a link whose code comes back to the app. */
export const AnalyticsModelSignInFlow = z.enum(["device_code", "paste_code"]);
/**
 * `sheet_*`: the Android page was requested as a sheet below the app (a browser without sheets
 * shows it full height), or it closed. A close after the sign-in connected is not counted.
 */
export const AnalyticsModelSignInStep = z.enum([
  "page_opened",
  "code_copied",
  "sheet_opened",
  "sheet_closed",
]);
/** Why a sign-in that issued a link or code did not connect. */
export const AnalyticsModelSignInEndReason = z.enum([
  // The provider said the code ran out.
  "expired",
  // The person chose Cancel, or an older app that sends no reason stopped it.
  "cancelled",
  // A newer try, or another provider, method or model, took its place.
  "replaced",
  // The person left the screen or closed it.
  "left",
  "provider_refused",
  // The wait for the person ran out.
  "timed_out",
  // The provider accepted the sign-in, and saving the connection failed.
  "save_failed",
  // Its server stopped, or the app gave up on its own error.
  "interrupted",
]);
/** The reasons an app gives when it stops a sign-in itself. */
export const ModelSignInCancelReason = AnalyticsModelSignInEndReason.extract([
  "cancelled",
  "replaced",
  "left",
  "interrupted",
]);
/** What the provider refused, as a class. Never its message. */
export const AnalyticsModelSignInErrorClass = z.enum([
  "denied",
  "invalid_code",
  "rejected",
  "rate_limited",
  "unavailable",
  "other",
]);
const modelSignIn = { ...modelConnect, flow: AnalyticsModelSignInFlow };
const durationMs = z.number().int().nonnegative();
export const AnalyticsModelSignInStepInput = z
  .object({ loginId: z.string().min(1).max(64), step: AnalyticsModelSignInStep })
  .strict();
export const AnalyticsPlan = z.enum(["own_key", "credits"]);
const AnalyticsBillingProvider = z.string().regex(/^[a-z0-9-]{1,32}$/);
/** A paid plan and what it bills each period; credits bill monthly and have no tier. */
const planTerms = {
  plan: AnalyticsPlan,
  tier: ByokTierSchema.optional(),
  interval: ByokIntervalSchema,
  amountCents: z.number().int().positive(),
  billingProvider: AnalyticsBillingProvider.optional(),
};
/**
 * The billing provider's id for the paying organization's customer, so billing data joins to the
 * owner's pseudonymous analytics person. Never an email or a name.
 */
export const AnalyticsBillingCustomerId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const billing = { ...planTerms, billingCustomerId: AnalyticsBillingCustomerId };
/** How a trial ended: its first charge paid, failed and awaiting payment, or stopped without one. */
export const AnalyticsTrialOutcome = z.enum(["paid", "payment_failed", "cancelled"]);
export type AnalyticsTrialOutcome = z.infer<typeof AnalyticsTrialOutcome>;
/** Properties set on a person rather than on one event. */
export const AnalyticsPersonProperties = z
  .object({
    billingCustomerId: AnalyticsBillingCustomerId.optional(),
    signupSurveyReason: z.string().min(1).max(SIGNUP_SURVEY_REASON_MAX).optional(),
    signupSurveySource: z.string().min(1).max(SIGNUP_SURVEY_SOURCE_MAX).optional(),
  })
  .strict()
  .refine((properties) => Object.keys(properties).length > 0, {
    message: "At least one person property is required",
  });
export type AnalyticsPersonProperties = z.infer<typeof AnalyticsPersonProperties>;
/**
 * The mails of a person's lifecycle sequence. One job sends each, no two within a day of each
 * other, and each at most once per person.
 */
export const LIFECYCLE_EMAIL_KINDS = [
  "model-credit",
  "agent-import",
  "first-job",
  "getting-started",
  "unfinished-checkout",
  "checkout-help",
  "went-quiet",
  "first-schedule",
  "two-weeks",
  "plan-ended",
] as const;
export const LifecycleEmailKind = z.enum(LIFECYCLE_EMAIL_KINDS);
export type LifecycleEmailKind = z.infer<typeof LifecycleEmailKind>;

export const AnalyticsEvent = z.discriminatedUnion("name", [
  StarterCreditFailure.extend({
    name: z.enum([
      "starter_credits_recovery_shown",
      "starter_credits_recovery_clicked",
      "starter_credits_recovery_succeeded",
    ]),
  }),
  SignupAttribution.extend({ name: z.literal("account_created") }).strict(),
  z.object({ name: z.literal("signed_in") }).strict(),
  z.object({ name: DesktopSsoEvent }).strict(),
  DesktopCheckoutInput.extend({ name: z.literal("desktop_checkout") }),
  AnalyticsVoiceTimingInput.extend({ name: z.literal("voice_timing") }),
  z.object({ name: z.literal("screen_viewed"), ...AnalyticsScreenInput.shape }).strict(),
  z.object({ name: z.literal("product_changelog"), ...AnalyticsChangelogInput.shape }).strict(),
  z
    .object({
      name: z.literal("onboarding_checklist_interacted"),
      ...AnalyticsOnboardingChecklistInput.shape,
    })
    .strict(),
  // Named origin because the collector reserves source: "product".
  z
    .object({
      name: z.literal("bot_created"),
      origin: AnalyticsBotCreateOrigin,
      templateId: z
        .string()
        .regex(/^[a-z0-9][a-z0-9-]{0,63}$/)
        .optional(),
    })
    .strict(),
  z.object({ name: z.literal("primary_bot_created") }).strict(),
  z.object({ name: z.literal("bot_archived") }).strict(),
  z.object({ name: z.literal("bot_deleted") }).strict(),
  z
    .object({
      name: z.literal("routine_created"),
      triggerKind: AnalyticsRoutineTriggerKind,
      origin: AnalyticsRoutineOrigin,
    })
    .strict(),
  z.object({ name: z.literal("routine_toggled"), active: z.boolean() }).strict(),
  z.object({ name: z.literal("routine_deleted") }).strict(),
  z.object({ name: z.literal("message_sent"), trigger: AnalyticsTrigger }).strict(),
  z
    .object({
      name: z.literal("proactive_settings_changed"),
      primary: z.boolean(),
      enabled: z.boolean(),
    })
    .strict(),
  z.object({ name: z.literal("proactive_draft_requested") }).strict(),
  z
    .object({
      name: z.literal("run_started"),
      trigger: AnalyticsTrigger,
      proactive: z.literal(true).optional(),
    })
    .strict(),
  z
    .object({
      name: z.literal("run_completed"),
      trigger: AnalyticsTrigger,
      proactive: z.literal(true).optional(),
      posted: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      name: z.literal("run_failed"),
      proactive: z.literal(true).optional(),
      trigger: AnalyticsTrigger,
      errorKind: AnalyticsErrorKind,
    })
    .strict(),
  z
    .object({
      name: z.literal("model_connect_started"),
      ...modelConnect,
      appVersion: AnalyticsAppVersion.optional(),
    })
    .strict(),
  z
    .object({
      name: z.literal("model_connected"),
      ...modelConnect,
      flow: AnalyticsModelSignInFlow.optional(),
      /** From the sign-in's link or code to the saved connection. */
      durationMs: durationMs.optional(),
    })
    .strict(),
  z.object({ name: z.literal("model_connect_code_issued"), ...modelSignIn }).strict(),
  z.object({ name: z.literal("model_connect_page_opened"), ...modelSignIn }).strict(),
  z.object({ name: z.literal("model_connect_code_copied"), ...modelSignIn }).strict(),
  z.object({ name: z.literal("model_connect_sheet_opened"), ...modelSignIn }).strict(),
  z.object({ name: z.literal("model_connect_sheet_closed"), ...modelSignIn }).strict(),
  // Every sign-in that issued a link or code and did not connect, once. Its failures are
  // counted here only: model_connect_failed covers a try that never issued a link or code.
  z
    .object({
      name: z.literal("model_connect_ended"),
      ...modelSignIn,
      reason: AnalyticsModelSignInEndReason,
      errorClass: AnalyticsModelSignInErrorClass.optional(),
      durationMs,
    })
    .strict(),
  z
    .object({
      name: z.literal("model_connect_failed"),
      ...modelConnect,
      errorKind: AnalyticsErrorKind,
    })
    .strict(),
  // An app connection starting, turning connected, or being disconnected. Only an id from the
  // fixed integrations catalog, checked by the caller; never the account or its name.
  z
    .object({
      name: z.literal("tool_connect_started"),
      app: z
        .string()
        .regex(/^[a-z0-9][a-z0-9-]{0,63}$/)
        .optional(),
      reconnect: z.boolean(),
    })
    .strict(),
  z
    .object({
      name: z.literal("tool_connected"),
      app: z
        .string()
        .regex(/^[a-z0-9][a-z0-9-]{0,63}$/)
        .optional(),
    })
    .strict(),
  z
    .object({
      name: z.literal("tool_disconnected"),
      app: z
        .string()
        .regex(/^[a-z0-9][a-z0-9-]{0,63}$/)
        .optional(),
    })
    .strict(),
  // A manual edit in bot settings; which setting only, never its value.
  z.object({ name: z.literal("bot_setting_changed"), setting: AnalyticsBotSetting }).strict(),
  // Someone asked for a computer to be repaired; whether it worked shows in the logs.
  z
    .object({
      name: z.literal("computer_repair_started"),
      action: z.enum(["reset", "recover"]),
    })
    .strict(),
  // Free-text fields have email addresses redacted via signupSurveyAnalyticsText.
  // Named surveySource because the collector reserves source: "product".
  z
    .object({
      name: z.literal("signup_survey_answered"),
      skipped: z.boolean(),
      use: z.enum(SIGNUP_SURVEY_USES).optional(),
      teamSize: z.enum(SIGNUP_SURVEY_TEAM_SIZES).optional(),
      reason: z.string().min(1).max(SIGNUP_SURVEY_REASON_MAX).optional(),
      surveySource: z.string().min(1).max(SIGNUP_SURVEY_SOURCE_MAX).optional(),
    })
    .strict(),
  z.object({ name: z.literal("checkout_opened"), ...planTerms }).strict(),
  z.object({ name: z.literal("subscription_started"), ...billing, trial: z.boolean() }).strict(),
  z
    .object({
      name: z.literal("subscription_first_paid"),
      ...billing,
      paymentDateEstimated: z.literal(true).optional(),
    })
    .strict(),
  // Once per trial: converted only when its first charge was paid.
  z
    .object({
      name: z.literal("trial_ended"),
      ...billing,
      converted: z.boolean(),
      outcome: AnalyticsTrialOutcome,
    })
    .strict(),
  // A trial that ended on a failed first charge, paid later. Its trial_ended stays unconverted.
  z.object({ name: z.literal("payment_recovered"), ...billing }).strict(),
  // Which lifecycle mail went out; never the address or the person.
  z.object({ name: z.literal("lifecycle_email_sent"), email: LifecycleEmailKind }).strict(),
  // An own-key plan's owner was given the one-time model credit, and a model call first spent it.
  z.object({ name: z.literal("model_credit_granted") }).strict(),
  z.object({ name: z.literal("model_credit_grant_spent") }).strict(),
  // How a person answered an onboarding opener card; never the answer text.
  z
    .object({
      name: z.literal("onboarding_opener_answered"),
      opener: z.enum(["intro_ask", "focus_choice"]),
      method: z.enum(["option", "freeform", "dismissed"]),
      optionId: z
        .string()
        .regex(/^[a-z0-9_-]{1,32}$/)
        .optional(),
    })
    .strict(),
  // A getting-started milestone was credited on Cloud.
  z
    .object({
      name: z.literal("onboarding_checklist_reward_granted"),
      step: OnboardingChecklistStepIdSchema,
      rewardCents: z.number().int().positive(),
    })
    .strict(),
  // Only the fixed reason; the comment stays in the database.
  z
    .object({
      name: z.literal("subscription_cancel_feedback"),
      billingCustomerId: AnalyticsBillingCustomerId,
      billingProvider: AnalyticsBillingProvider.optional(),
      reason: z.enum(BILLING_CANCELLATION_REASONS).optional(),
      commented: z.boolean(),
    })
    .strict(),
]);
export type AnalyticsEvent = z.infer<typeof AnalyticsEvent>;

export type AnalyticsScreen = z.infer<typeof AnalyticsScreen>;
export type AnalyticsErrorKind = z.infer<typeof AnalyticsErrorKind>;
export type AnalyticsBotSetting = z.infer<typeof AnalyticsBotSetting>;
export type AnalyticsModelConnectMethod = z.infer<typeof AnalyticsModelConnectMethod>;
export type AnalyticsSurface = z.infer<typeof AnalyticsSurface>;
export type AnalyticsModelSignInFlow = z.infer<typeof AnalyticsModelSignInFlow>;
export type AnalyticsModelSignInStep = z.infer<typeof AnalyticsModelSignInStep>;
export type AnalyticsModelSignInEndReason = z.infer<typeof AnalyticsModelSignInEndReason>;
export type ModelSignInCancelReason = z.infer<typeof ModelSignInCancelReason>;
export type AnalyticsModelSignInErrorClass = z.infer<typeof AnalyticsModelSignInErrorClass>;
