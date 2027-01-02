import * as z from "zod";
import { BotSectionSchema, ListedBotSchema } from "../bots/bot.js";
import { BotAvatarSetSchema } from "../bots/bot-avatar.js";
import { NavLinkSchema } from "../clients/nav-links.js";
import { Id } from "../ids.js";
import { LabFeatureSchema } from "../labs.js";
import { RoutineSchema } from "../routines/routine.js";
import { GroupSchema } from "../spaces/groups.js";
import { SpaceSchema } from "../spaces/space.js";
import { ThreadSnapshotSchema } from "../threads/thread.js";
import { AccountChatPreferencesSchema, AvatarStyleSchema } from "./preferences.js";

export * from "./signup-survey.js";

// Older servers may still advertise the retired short-texts lab.
const AccountLabsSchema = z
  .array(LabFeatureSchema.or(z.literal("brief_updates")))
  .default([])
  .transform((labs) => labs.filter((lab) => lab !== "brief_updates"));

const meObject = z.object({
  meetingsEnabled: z.boolean().optional(),
  /** The public origin outside services post webhooks to, when the deployment publishes one. */
  inboundOrigin: z.string().optional(),
  maxUploadSizeBytes: z.number().int().positive().optional(),
  maxAttachmentsPerMessage: z.number().int().positive().optional(),
  /** Labs features this account turned on. Absent from servers that predate Labs. */
  labs: AccountLabsSchema,
  /** Labs features this account can switch; the deployment turns the rest on for everyone. */
  labsAvailable: AccountLabsSchema,
  /** Deprecated: kept optional for older clients that predate Labs. */
  ticketBoardEnabled: z.boolean().default(false),
  phoneCallsEnabled: z.boolean().default(false),
  /** Operator-configured menu links. Absent from older servers. */
  navLinks: z.array(NavLinkSchema).default([]),
  /** False when the operator turned off the mobile support offer. Absent from older servers. */
  supportPromptEnabled: z.boolean().optional(),
  userId: Id,
  email: z.string().email(),
  name: z.string(),
  spaceId: Id,
  /** Deprecated: app accounts never have server administrator privileges. Always false. */
  isDeploymentOwner: z.boolean(),
  /** Self-hosted server access for the current account only. */
  serverAdminSetup: z
    .discriminatedUnion("role", [
      z.object({ role: z.literal("admin") }),
      z.object({ role: z.literal("verify") }),
      z.object({
        role: z.enum(["member", "unconfigured"]),
        needsVerification: z.boolean(),
        standalone: z.boolean(),
      }),
    ])
    .optional(),
  isAdmin: z.boolean().default(false),
  needsModel: z.boolean(),
  starterCredits: z.boolean().optional(),
  defaultProvider: z.string().nullable(),
  defaultModel: z.string().nullable(),
  /** The member's own connection the default model runs on. Absent from older servers. */
  defaultCredentialId: z.string().nullable().optional(),
  /** Provider the active default runs on with the server's own credentials, without a key. */
  hostCredentialProvider: z.string().nullable(),
  /** Kind of those credentials, e.g. "AWS IAM"; set with hostCredentialProvider. */
  hostCredentialSource: z.string().nullable(),
  computerHost: z.enum(["docker", "this-mac"]).nullable(),
  canChooseHostComputer: z.boolean(),
  sandboxProvider: z.string(),
  /** Whether Settings may choose where computers run. Absent from older servers. */
  computerSettingsEnabled: z.boolean().optional(),
  /** Whether a bot can be shared as a template: this server has admins to review it. */
  templateSharingEnabled: z.boolean().optional(),
  /** Whether this account can add stdio MCP servers here. Absent from older servers. */
  mcpStdioEnabled: z.boolean().default(false),
  avatarStyle: AvatarStyleSchema,
  /** The icon set new and unpinned bots wear. Absent from servers that predate it. */
  botAvatarSet: BotAvatarSetSchema.optional(),
  /** Absent from servers that predate account-level chat preferences. */
  chatPreferences: AccountChatPreferencesSchema.optional(),
  /**
   * The user's IANA timezone, or null when unset (bots then see UTC only).
   * Absent from servers that predate it.
   */
  timezone: z.string().nullable().optional(),
  /**
   * The app language last reported for the user, or null until an app reports it.
   * Absent from servers that predate it.
   */
  locale: z.string().nullable().optional(),
  billingEnabled: z.boolean(),
  /** True until a user of a billing deployment answers or skips the signup survey. Absent from older servers. */
  needsSignupSurvey: z.boolean().optional(),
  /** True when the user is in the walkthrough variant of the onboarding-walkthrough A/B test. */
  onboardingWalkthrough: z.boolean().optional(),
  /** The wallet bots can spend from, when this deployment offers one. Absent from older servers. */
  paymentWalletProvider: z.object({ id: z.string(), name: z.string() }).nullable().optional(),
  /** When this account was created; used to skip product changelog items older than signup. */
  accountCreatedAt: z.string().optional(),
  /** Product changelog entry ids this user has dismissed. Absent from older servers. */
  dismissedChangelogIds: z.array(z.string()).optional(),
});
type MeObject = typeof meObject;
// Named so the app contract's type refers to it; spelled out it passes TypeScript's limit (TS7056).
export interface MeSchema extends MeObject {}
export const MeSchema: MeSchema = meObject;
export type Me = z.infer<typeof MeSchema>;

export const AppBootstrapSchema = z.object({
  me: MeSchema,
  bots: z.array(ListedBotSchema),
  groups: z.array(GroupSchema),
  botSections: z.array(BotSectionSchema),
  archivedBots: z.array(ListedBotSchema),
  archivedGroups: z.array(GroupSchema),
  thread: ThreadSnapshotSchema.nullable(),
  routines: z.array(RoutineSchema),
  spaces: z.array(SpaceSchema),
  /** As SpaceNavigation's `firstBotDue`. */
  firstBotDue: z.boolean().default(true),
  /** Set when the requested bot is the caller's but lives in another of their Spaces. */
  botSpaceId: Id.optional(),
  /** Set when the requested group is one the caller can open in another of their Spaces. */
  groupSpaceId: Id.optional(),
});
export type AppBootstrap = z.infer<typeof AppBootstrapSchema>;
