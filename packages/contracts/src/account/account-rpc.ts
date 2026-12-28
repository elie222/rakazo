import { oc } from "@orpc/contract";
import * as z from "zod";
import {
  AnnouncementFeedSchema,
  AnnouncementSchema,
  AnnouncementUpdateInput,
  AnnouncementWriteInput,
} from "../announcements/announcements.js";
import { ApiKeyNameSchema, ApiKeySchema, CreatedApiKeySchema } from "../bot-access/bot-access.js";
import { BotAvatarSetSchema } from "../bots/bot-avatar.js";
import { FEEDBACK_DESCRIPTION_MAX_LENGTH, FEEDBACK_KINDS } from "../bots/builtin-tools.js";
import { Id } from "../ids.js";
import { LabFeatureSchema } from "../labs.js";
import { botId } from "../rpc/inputs.js";
import { SettingsScopeSchema } from "../settings-scope.js";
import { ExportManifestSchema } from "./account-export.js";
import { AiConsentQuerySchema, AiConsentStatusSchema } from "./ai-consent.js";
import {
  AnalyticsChangelogInput,
  AnalyticsModelSignInStepInput,
  AnalyticsOnboardingChecklistInput,
  AnalyticsScreenInput,
  AnalyticsVoiceTimingInput,
  DesktopCheckoutInput,
  StarterCreditRecoveryInput,
} from "./analytics.js";
import { AuditEventListInputSchema, AuditEventPageSchema } from "./audit-events.js";
import { AppBootstrapSchema, MeSchema, SignupSurveySchema } from "./me.js";
import { OnboardingChecklistSchema } from "./onboarding-checklist.js";
import {
  AccountChatPreferencesPatchSchema,
  AppLocaleSchema,
  AvatarStyleSchema,
  TimeZoneSchema,
} from "./preferences.js";
import { SecurityEventListInputSchema, SecurityEventSchema } from "./security-events.js";

export const accountRpc = {
  /** Admins only: how far this server's build is behind the newest stable release, or null. */
  releaseFreshness: oc.output(
    z.object({ latestRelease: z.string(), daysBehind: z.number().int().positive() }).nullable(),
  ),
  mcpConsent: oc
    .input(z.object({ accept: z.boolean(), query: z.string().min(1).max(32_768) }))
    .output(z.object({ url: z.string() })),
  mcpClients: {
    list: oc.output(z.array(z.object({ id: Id, label: z.string().nullable() }))),
    disconnect: oc.input(z.object({ id: Id })).output(z.object({ ok: z.literal(true) })),
  },
  /** Keys that let scripts and other agents use the account's bots through the public API. */
  apiKeys: {
    list: oc.output(z.array(ApiKeySchema)),
    settingsPage: oc.output(z.object({ url: z.url() })),
    /** Needs a recent identity confirmation on this session (IDENTITY_CONFIRMATION_REQUIRED). */
    create: oc.input(z.object({ name: ApiKeyNameSchema })).output(CreatedApiKeySchema),
    revoke: oc.input(z.object({ id: Id })).output(z.object({ ok: z.literal(true) })),
  },
  analytics: {
    starterCreditRecovery: oc
      .input(StarterCreditRecoveryInput)
      .output(z.object({ attempt: z.number().int().positive().nullable() })),
    desktopCheckout: oc.input(DesktopCheckoutInput).output(z.object({ ok: z.literal(true) })),
    voiceTiming: oc.input(AnalyticsVoiceTimingInput).output(z.object({ ok: z.literal(true) })),
    screen: oc.input(AnalyticsScreenInput).output(z.object({ ok: z.literal(true) })),
    changelog: oc.input(AnalyticsChangelogInput).output(z.object({ ok: z.literal(true) })),
    onboardingChecklist: oc
      .input(AnalyticsOnboardingChecklistInput)
      .output(z.object({ ok: z.literal(true) })),
    /** A step of a subscription sign-in only the app can see. */
    modelSignInStep: oc
      .input(AnalyticsModelSignInStepInput)
      .output(z.object({ ok: z.literal(true) })),
  },
  aiConsent: {
    status: oc.input(AiConsentQuerySchema).output(AiConsentStatusSchema),
    allow: oc
      .input(
        z.object({
          scope: z.string(),
          version: z.string(),
          keys: z.array(z.string()).min(1).max(200),
          pageId: z.string().optional(),
          routineId: z.string().optional(),
          /** The settings copy the reviewed recipients came from, as in `status`. */
          settingsScope: SettingsScopeSchema.optional(),
        }),
      )
      .output(AiConsentStatusSchema),
    /** Records "Not now" for recipients the request, named as in `status`, can run without. */
    decline: oc
      .input(
        z.object({
          scope: z.string(),
          version: z.string(),
          keys: z.array(z.string()).min(1).max(200),
          botId: z.string().optional(),
          groupId: z.string().optional(),
          routineId: z.string().optional(),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    revoke: oc
      .input(
        z.object({
          key: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .nullable(),
        }),
      )
      .output(AiConsentStatusSchema),
  },
  health: oc.output(z.object({ ok: z.literal(true), version: z.string() })),
  me: oc.output(MeSchema),
  feedback: {
    submit: oc
      .input(
        z.object({
          kind: z.enum(FEEDBACK_KINDS),
          description: z.string().trim().min(1).max(FEEDBACK_DESCRIPTION_MAX_LENGTH),
        }),
      )
      .output(z.object({ id: Id })),
  },
  preferences: {
    update: oc
      .input(
        z
          .object({
            avatarStyle: AvatarStyleSchema.optional(),
            /** Restyles every bot not pinned to another set, and is what new bots get. */
            botAvatarSet: BotAvatarSetSchema.optional(),
            chatPreferences: AccountChatPreferencesPatchSchema.refine(
              (patch) => Object.values(patch).some((value) => value !== undefined),
              { message: "Nothing to update" },
            ).optional(),
            timezone: TimeZoneSchema.nullable().optional(),
            /** The language the app runs in, so emails can be written in it. */
            locale: AppLocaleSchema.optional(),
            /** Toggles one Labs feature without disturbing other stored lab keys. */
            labToggle: z.object({ feature: LabFeatureSchema, enabled: z.boolean() }).optional(),
            /** Marks one or more product changelog entries dismissed for this account. */
            dismissChangelogIds: z.array(z.string().min(1).max(120)).min(1).max(50).optional(),
          })
          .refine(
            (input) =>
              input.avatarStyle !== undefined ||
              input.botAvatarSet !== undefined ||
              input.chatPreferences !== undefined ||
              input.timezone !== undefined ||
              input.locale !== undefined ||
              input.labToggle !== undefined ||
              input.dismissChangelogIds !== undefined,
            { message: "Nothing to update" },
          ),
      )
      .output(MeSchema),
    /** Saves a detected timezone only while none is saved, so it never replaces a choice. */
    adoptTimezone: oc.input(z.object({ timezone: TimeZoneSchema })).output(MeSchema),
  },
  bootstrap: oc
    .input(
      z.object({ inbox: z.boolean().optional(), botId: Id.optional(), groupId: Id.optional() }),
    )
    .output(AppBootstrapSchema),
  /** Deployment-owner view of the append-only security event log, newest first. */
  security: {
    events: oc.input(SecurityEventListInputSchema).output(z.array(SecurityEventSchema)),
  },
  /** The organization's audit log, newest first: everyone's for owners and admins, a member's own otherwise. */
  audit: {
    events: oc.input(AuditEventListInputSchema).output(AuditEventPageSchema),
  },
  onboarding: {
    /** Record the optional signup survey; an empty submission marks it skipped. */
    signupSurvey: oc.input(SignupSurveySchema).output(z.object({ ok: z.literal(true) })),
    /** Getting-started checklist progress and Cloud credit rewards for new accounts. */
    checklist: oc.output(OnboardingChecklistSchema),
    /**
     * The Space's first-run bot, created and greeted when the Space has never held a chat; null
     * once it has (or had) other bots, so deleting them never brings it back.
     */
    firstBot: oc.output(z.object({ botId: Id.nullable() })),
    /** Seed the first-run greeting into the bot's thread (focus card is separate). */
    start: oc
      .input(z.object({ botId: Id }))
      .output(z.object({ ok: z.literal(true), firstBot: z.boolean() })),
    /** Post the focus choice card when the thread is still idle. */
    promptFocus: oc.input(z.object({ botId: Id })).output(z.object({ ok: z.literal(true) })),
    /** Answer the focus choice; posts the app cards. Does not rename the bot. */
    choose: oc
      .input(z.object({ botId: Id, optionId: z.string() }))
      .output(z.object({ ok: z.literal(true) })),
    /** Dismiss the unanswered focus card without choosing an option. */
    dismissFocus: oc.input(z.object({ botId: Id })).output(z.object({ ok: z.literal(true) })),
    /** Resolve an app connection card and carry on with work that was waiting for the app. */
    appConnected: oc
      .input(
        z.object({
          botId: Id,
          threadId: Id.optional(),
          /** The card's own message, so it is found however far back it is. */
          messageId: Id.optional(),
          organizationConnectionId: Id.optional(),
          provider: z.string(),
          /** Omitted for the server's default connector. */
          connectorId: z.string().optional(),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
  },
  /** Deployment-wide notices every signed-in user can read, newest first, pinned ahead of the rest. */
  announcements: {
    list: oc.output(AnnouncementFeedSchema),
    markRead: oc.output(z.object({ ok: z.literal(true) })),
    create: oc.input(AnnouncementWriteInput).output(AnnouncementSchema),
    update: oc.input(AnnouncementUpdateInput).output(AnnouncementSchema),
    remove: oc.input(z.strictObject({ id: Id })).output(z.object({ ok: z.literal(true) })),
  },
  export: {
    bot: oc.input(botId).output(ExportManifestSchema),
    accountPage: oc.output(z.object({ url: z.url(), importUrl: z.url().optional() })),
    /**
     * A one-time token for `GET /api/account/export?token=`, which streams the account zip. Needs
     * a recent identity confirmation on this session (IDENTITY_CONFIRMATION_REQUIRED).
     */
    accountToken: oc.output(z.object({ token: z.string() })),
  },
};
