import * as z from "zod";
import { Id } from "../ids.js";

export const MessagingLinkedIdentitySchema = z.object({
  replyOnly: z.boolean().optional(),
  id: Id,
  provider: z.string(),
  address: z.string(),
  /** The sender's name in their chat app, when it reported one; shown instead of the address. */
  displayName: z.string().optional(),
  botId: Id,
  botName: z.string(),
  /** Workspace DMs can only reach a bot in the Space the app was connected to. */
  workspaceSpaceId: Id.optional(),
});

const MessagingBotChoiceSchema = z.object({
  id: Id,
  name: z.string(),
  /** Set when the choices span more than one Space. */
  spaceName: z.string().optional(),
});

export const MessagingInstallationSummarySchema = z.object({
  id: Id,
  provider: z.string(),
  workspaceName: z.string(),
  botId: Id,
  botName: z.string().optional(),
  /** The owner's bots in the workspace's Space, any of which can answer there. */
  bots: z.array(MessagingBotChoiceSchema).optional(),
});
export type MessagingInstallationSummary = z.infer<typeof MessagingInstallationSummarySchema>;
export const MessagingInstallationsStatusSchema = z.object({
  available: z.boolean(),
  /** A teammate's workspace in this space accepts the user's personal DM link. */
  personalLinkAvailable: z.boolean().optional(),
  installations: z.array(MessagingInstallationSummarySchema),
  /** The caller's own bots in every Space they belong to, any of which can answer in a new workspace. */
  bots: z.array(MessagingBotChoiceSchema).optional(),
});
export type MessagingInstallationsStatus = z.infer<typeof MessagingInstallationsStatusSchema>;

export const MessagingStatusSchema = z.object({
  enabled: z.boolean(),
  /** Messaging platforms mounted on this deployment (sendblue, slack, …). */
  providers: z.array(z.string()),
  /** Where to send a link code, by provider, for platforms reached through one line. */
  addresses: z.record(z.string(), z.string()).optional(),
  /** True when unknown senders auto-provision their own accounts. */
  openSignup: z.boolean(),
  /** The caller's linked chat apps, one entry per (provider, address). */
  identities: z.array(MessagingLinkedIdentitySchema),
  /** The caller's unlinked bots across their Spaces, when requested. */
  linkableBots: z
    .array(z.object({ id: Id, name: z.string(), spaceId: Id, spaceName: z.string() }))
    .optional(),
  /** A workspace can be connected using a bot owned by this person in the current Space. */
  hasWorkspaceBot: z.boolean().optional(),
  /**
   * The caller's bots that answer workspace channels, in this Space or for the whole server, once
   * per bot and chat app.
   */
  channelBots: z.array(z.object({ botId: Id, provider: z.string() })).optional(),
  /** Chat apps reached only through workspace installations; a link made without one is retired. */
  workspaceProviders: z.array(z.string()).optional(),
  /** True when this user can bring their own Linq account (iMessage/SMS or WhatsApp). */
  personalLinqAvailable: z.boolean().optional(),
  /** True when this user can configure deployment-wide messaging apps in the UI. */
  canManageDeployment: z.boolean().optional(),
  /** Public app names only. No deployment configuration is disclosed. */
  setupApps: z.array(z.string()).optional(),
});
export type MessagingStatus = z.infer<typeof MessagingStatusSchema>;

export const MessagingChannelMembershipSchema = z.object({
  /** One row per linked identity: the same group can hold two of the caller's. */
  id: Id,
  channelId: Id,
  /** Which of the caller's linked chat apps this membership belongs to. */
  identityId: Id,
  provider: z.string(),
  name: z.string().nullable(),
  status: z.enum(["invited", "approved", "declined", "left"]),
  memberCount: z.number().int().nonnegative(),
});
export type MessagingChannelMembership = z.infer<typeof MessagingChannelMembershipSchema>;

export const MessagingAgentConnectionSchema = z.object({
  id: Id,
  /** The caller's own bot on this connection. */
  botId: Id,
  peerBotName: z.string(),
  peerOwnerLabel: z.string(),
  status: z.enum(["pending", "approved", "declined", "revoked"]),
  /** true when the caller's bot is the target (only the target can respond). */
  incoming: z.boolean(),
});
export type MessagingAgentConnection = z.infer<typeof MessagingAgentConnectionSchema>;

export const PersonalLinqProviderSchema = z.enum(["linq", "linq-whatsapp"]);
export type PersonalLinqProvider = z.infer<typeof PersonalLinqProviderSchema>;

export const PersonalLinqConnectionSchema = z.object({
  id: Id,
  provider: PersonalLinqProviderSchema,
  phoneNumber: z.string(),
  botId: Id,
  botName: z.string().optional(),
  webhookUrl: z.string(),
  allowedMarkets: z.array(z.string()).optional(),
});
export type PersonalLinqConnection = z.infer<typeof PersonalLinqConnectionSchema>;

const DeploymentMessagingFieldSchema = z.object({
  key: z.string(),
  label: z.string(),
  secret: z.boolean().optional(),
  required: z.boolean().optional(),
  placeholder: z.string().optional(),
  defaultValue: z.string().optional(),
  options: z.array(z.object({ value: z.string(), label: z.string() })).optional(),
});
export type DeploymentMessagingField = z.infer<typeof DeploymentMessagingFieldSchema>;

export const DeploymentMessagingProviderSchema = z.object({
  provider: z.string(),
  label: z.string(),
  configured: z.boolean(),
  enabled: z.boolean(),
  source: z.enum(["database", "environment", "none"]),
  address: z.string().optional(),
  webhookUrl: z.string(),
  fields: z.array(DeploymentMessagingFieldSchema),
});
export type DeploymentMessagingProvider = z.infer<typeof DeploymentMessagingProviderSchema>;
