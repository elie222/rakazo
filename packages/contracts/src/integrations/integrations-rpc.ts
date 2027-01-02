import { oc } from "@orpc/contract";
import * as z from "zod";
import { hasNoNulByte, Id, NO_NUL_MESSAGE } from "../ids.js";
import { botId } from "../rpc/inputs.js";
import { settingsScopeInput } from "../settings-scope.js";
import {
  ActionApprovalRuleSchema,
  ActionAutoReviewSettingsSchema,
  ApprovalModeSchema,
  EffectiveApprovalTargetSchema,
  isValidCommandRuleValue,
  parseConnectionToolRuleValue,
} from "./approvals.js";
import {
  CATALOG_SEARCH_QUERY_MAX_LENGTH,
  ConnectionCatalogItemSchema,
  ConnectionLabelSchema,
  ConnectionSchema,
  IntegrationCatalogResultSchema,
} from "./connections.js";
import {
  IntegrationProviderConfigSchema,
  IntegrationSetupStateSchema,
} from "./integration-settings.js";
import {
  BotMcpServerSchema,
  McpDefaultOAuthClientInput,
  McpDefaultOAuthClientsSchema,
  McpRemoteEndpointSchema,
  McpServerAccountInput,
  McpServerConfigInput,
  McpServerSchema,
  McpSourcePresetSchema,
  McpToolNamesSchema,
} from "./mcp.js";
import { McpCapturesLoopbackSchema, McpOAuthClientKindSchema } from "./mcp-oauth-return.js";
import {
  DeploymentMessagingProviderSchema,
  MessagingAgentConnectionSchema,
  MessagingChannelMembershipSchema,
  MessagingInstallationsStatusSchema,
  MessagingLinkedIdentitySchema,
  MessagingStatusSchema,
  PersonalLinqConnectionSchema,
  PersonalLinqProviderSchema,
} from "./messaging.js";
import {
  CapabilityInstallSchema,
  PluginMarketplaceCatalogSchema,
  PluginPartSchema,
  PluginPreviewSchema,
  PluginSubmissionCountsSchema,
  PluginSubmissionReviewSchema,
  PluginSubmissionSchema,
  PluginSubmissionStatusSchema,
  SkillDirectoryEntrySchema,
} from "./plugins.js";

const OAuthCard = z.object({ botId: Id, threadId: Id, messageId: Id });
const AppOAuthCard = OAuthCard.extend({ appProvider: z.string().min(1).max(100) });

const McpOAuthBeginSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("authorization_required"),
    sessionId: Id,
    authorizationUrl: z.string().url(),
  }),
  z.object({ status: z.enum(["already_connected", "authorization_not_requested"]) }),
]);

/** A decision on a chat's MCP card; `messageId` names the card when it came from one. */
const McpCardDecisionInput = z.object({
  botId: Id,
  serverId: Id,
  threadId: Id.optional(),
  messageId: Id.optional(),
});

/** Which agents can use an MCP server: all of them, or only `botIds`. */
const McpServerAccessInput = z.object({
  allBots: z.boolean(),
  botIds: z.array(Id).max(500).default([]),
});

const McpServerEditInput = z.object({
  id: Id,
  config: McpServerConfigInput,
  expectedRevision: z.number().int().nonnegative().optional(),
});

const approvalWriteInput = settingsScopeInput.extend({
  /** When supplied, edit only if this copy still applies in the same Space. */
  expectedTarget: EffectiveApprovalTargetSchema.optional(),
});

const AppPermissionToolSchema = z.object({
  name: z.string(),
  description: z.string(),
  /** The provider's own read-only hint; the name decides when it is absent. */
  readOnly: z.boolean().optional(),
  approvalKey: z.string().optional(),
});

const ConnectionBeginInput = z.object({
  connectorId: z.string().optional(),
  provider: z.string(),
  displayName: ConnectionLabelSchema,
});
const ConnectionBeginOutput = z.object({
  connectionId: Id,
  authorizationUrl: z.string().nullable(),
});

export const integrationsRpc = {
  marketplace: {
    catalog: oc
      .input(z.object({ query: z.string().trim().max(200).default("") }))
      .output(PluginMarketplaceCatalogSchema),
    skillDirectorySearch: oc
      .input(z.object({ query: z.string().trim().min(2).max(100) }))
      .output(z.object({ results: z.array(SkillDirectoryEntrySchema) })),
    /** Admins only. */
    submissions: oc
      .input(z.object({ status: PluginSubmissionStatusSchema.default("pending") }))
      .output(z.array(PluginSubmissionSchema)),
    /** Admins only. */
    submissionCounts: oc.output(PluginSubmissionCountsSchema),
    /** Admins only. */
    review: oc.input(PluginSubmissionReviewSchema).output(PluginSubmissionSchema),
  },
  capabilities: {
    list: oc.output(z.array(CapabilityInstallSchema)),
    sourcePresets: oc.output(z.array(McpSourcePresetSchema)),
    deviceFlow: {
      begin: oc.input(z.object({ presetId: z.string().trim().min(1).max(64) })).output(
        z.object({
          sessionToken: z.string().min(1),
          userCode: z.string().min(1),
          verificationUri: z.url({ protocol: /^https$/ }),
          expiresIn: z.number().int().positive(),
          interval: z.number().int().positive(),
        }),
      ),
      poll: oc.input(z.object({ sessionToken: z.string().min(1).max(8192) })).output(
        z.discriminatedUnion("status", [
          z.object({ status: z.literal("pending") }),
          z.object({
            status: z.literal("slow_down"),
            interval: z.number().int().positive().optional(),
          }),
          z.object({ status: z.literal("expired") }),
          z.object({ status: z.literal("denied") }),
          z.object({ status: z.literal("connected"), install: CapabilityInstallSchema }),
        ]),
      ),
    },
    catalogSearch: oc
      .input(
        z.object({
          query: z.string().trim().max(CATALOG_SEARCH_QUERY_MAX_LENGTH).default(""),
          usePublicCatalog: z.boolean().default(false),
        }),
      )
      .output(
        z.object({
          enabled: z.boolean(),
          results: z.array(IntegrationCatalogResultSchema),
        }),
      ),
    install: oc
      .input(
        z.object({
          kind: z.enum(["skill", "plugin", "mcp", "api", "graphql"]),
          name: z.string().min(1).max(120),
          source: z.string().min(1).max(2048),
          config: z.record(z.string(), z.unknown()).default({}),
          credential: z.string().max(16_384).optional(),
          /** Required for plugins: confirms the exact previewed package content. */
          pluginDigest: z
            .string()
            .regex(/^sha256:[a-f0-9]{64}$/)
            .optional(),
          /** Plugins only: which parts to add; all supported parts when omitted. */
          organization: z.boolean().optional(),
          pluginParts: z.array(PluginPartSchema).min(1).max(2).optional(),
        }),
      )
      .output(
        CapabilityInstallSchema.extend({
          /** After an API import: the operations kept, and those left out because they did not fit. */
          operationCount: z.number().int().nonnegative().optional(),
          omittedOperationCount: z.number().int().nonnegative().optional(),
        }),
      ),
    /** Add or remove parts of an installed plugin at its pinned version; no parts removes it. */
    pluginParts: oc
      .input(z.object({ id: Id, parts: z.array(PluginPartSchema).max(2) }))
      .output(z.object({ install: CapabilityInstallSchema.nullable() })),
    /** Fetch and parse a plugin repo without installing: shows the skills,
     * MCP endpoints, variables, and skipped parts before confirmation. */
    pluginPreview: oc
      .input(z.object({ source: z.string().min(1).max(2048) }))
      .output(PluginPreviewSchema),
    remove: oc.input(z.object({ id: Id })).output(z.object({ ok: z.literal(true) })),
  },
  mcp: {
    servers: {
      list: oc.output(z.array(McpServerSchema)),
      spaceAccess: oc.output(
        z.object({
          spaces: z.array(z.object({ id: Id, name: z.string() })),
          servers: z.array(
            z.object({
              id: Id,
              name: z.string(),
              availability: z.object({ allSpaces: z.boolean(), spaceIds: z.array(Id) }),
            }),
          ),
        }),
      ),
      create: oc.input(McpServerConfigInput).output(McpServerSchema),
      /** Separate procedures keep older servers from ignoring access restrictions. */
      createInSpaces: oc
        .input(
          z.object({
            config: McpServerConfigInput,
            access: McpServerAccessInput,
            spaceIds: z.array(Id).min(1),
          }),
        )
        .output(McpServerSchema),
      createForBots: oc
        .input(
          z.object({ config: McpServerConfigInput, botIds: McpServerAccessInput.shape.botIds }),
        )
        .output(McpServerSchema),
      /** `create` owned by the organization, for its owner and admins. Every member's agents in
       * each of its Spaces can use it. */
      createForOrganization: oc.input(McpServerConfigInput).output(McpServerSchema),
      /** Adds a remote server by URL, or reuses the one already added, and starts its sign-in.
       * The bot gets the server once the sign-in finishes, or at once when none is needed. */
      connect: oc
        .input(
          z.object({
            name: z.string().trim().min(1).max(120),
            endpoint: McpRemoteEndpointSchema,
            card: AppOAuthCard.optional(),
            account: z
              .object({
                id: Id,
                /** Omitted selects this account. Null adds one with a server-assigned name. */
                addName: McpServerAccountInput.shape.name.nullish(),
                editClient: z.boolean().optional(),
              })
              .optional(),
            offerSetup: z.boolean().optional(),
            botId: Id.optional(),
            redirectUri: z.string().url().optional(),
            client: McpOAuthClientKindSchema,
            capturesLoopback: McpCapturesLoopbackSchema,
          }),
        )
        .output(
          z.object({
            server: McpServerSchema,
            signIn: McpOAuthBeginSchema,
            setupRequired: z.boolean().optional(),
          }),
        ),
      /** Adds another account to a personal remote server, with the same bots as it. */
      addAccount: oc.input(McpServerAccountInput).output(McpServerSchema),
      update: oc
        .input(
          z.union([
            McpServerEditInput.extend({ card: AppOAuthCard.optional() }),
            z.object({ id: Id, secret: z.string().min(1).max(16384) }),
          ]),
        )
        .output(McpServerSchema),
      /** `update` with which agents can use the server, saved in one transaction. */
      save: oc
        .input(McpServerEditInput.extend({ access: McpServerAccessInput }))
        .output(McpServerSchema),
      remove: oc.input(z.object({ id: Id })).output(z.object({ ok: z.literal(true) })),
      /** Launch the server once (installing a stdio package if needed), list its tools, close it. */
      test: oc.input(z.object({ id: Id })).output(McpServerSchema),
      /** The server's tools, listed as `test` does, to set each one's approval. */
      tools: oc.input(z.object({ id: Id })).output(z.array(AppPermissionToolSchema)),
      organizationTools: oc
        .input(
          z.object({
            id: Id,
            expectedRevision: z.number().int().positive(),
            tools: McpToolNamesSchema.max(10000).nullable(),
          }),
        )
        .output(z.object({ ok: z.literal(true) })),
      /** Which agents can use the server: all of them, or only `botIds`. */
      agents: oc
        .input(z.object({ id: Id }).merge(McpServerAccessInput))
        .output(z.object({ server: McpServerSchema, assignments: z.array(BotMcpServerSchema) })),
    },
    /** Admin-only: OAuth clients every user's remote servers can sign in with. */
    defaultClients: {
      get: oc.output(McpDefaultOAuthClientsSchema),
      save: oc.input(McpDefaultOAuthClientInput).output(McpDefaultOAuthClientsSchema),
      remove: oc
        .input(z.object({ issuer: z.string().min(1).max(2048) }))
        .output(McpDefaultOAuthClientsSchema),
    },
    assignments: {
      list: oc.input(botId).output(z.array(BotMcpServerSchema)),
      all: oc.output(z.array(BotMcpServerSchema)),
      approve: oc.input(McpCardDecisionInput).output(BotMcpServerSchema),
      dismiss: oc.input(McpCardDecisionInput).output(z.object({ ok: z.literal(true) })),
      replace: oc
        .input(
          z.object({
            botId: Id,
            assignments: z.array(
              z.object({
                serverId: Id,
                allowAllTools: z.boolean().default(true),
                allowedTools: McpToolNamesSchema.max(500).default([]),
              }),
            ),
          }),
        )
        .output(z.array(BotMcpServerSchema)),
    },
    oauth: {
      begin: oc
        .input(
          z.object({
            serverId: Id,
            expectedEndpoint: z.string().url().optional(),
            botId: Id.optional(),
            card: OAuthCard.extend({
              appProvider: AppOAuthCard.shape.appProvider.optional(),
            }).optional(),
            redirectUri: z.string().url().optional(),
            client: McpOAuthClientKindSchema,
            capturesLoopback: McpCapturesLoopbackSchema,
          }),
        )
        .output(McpOAuthBeginSchema),
      sessionSpace: oc.input(z.object({ sessionId: Id })).output(Id.nullable()),
      complete: oc
        .input(z.object({ sessionId: Id, code: z.string().min(1), state: z.string().min(1) }))
        .output(z.object({ ok: z.literal(true), cardError: z.string().optional() })),
      disconnect: oc.input(z.object({ serverId: Id })).output(z.object({ ok: z.literal(true) })),
    },
  },
  integrationSetup: {
    get: oc.output(IntegrationSetupStateSchema),
    save: oc.input(IntegrationProviderConfigSchema).output(z.object({ ok: z.literal(true) })),
  },
  connections: {
    catalog: oc
      .input(z.object({ query: z.string().optional(), connectorId: z.string().optional() }))
      .output(z.array(ConnectionCatalogItemSchema)),
    list: oc.output(z.array(ConnectionSchema)),
    begin: oc.input(ConnectionBeginInput).output(ConnectionBeginOutput),
    beginForOrganization: oc.input(ConnectionBeginInput).output(ConnectionBeginOutput),
    reconnectOrganization: oc.input(z.object({ connectionId: Id })).output(ConnectionBeginOutput),
    complete: oc
      .input(z.object({ connectionId: Id, code: z.string().optional() }))
      .output(ConnectionSchema),
    rename: oc
      .input(
        z.object({
          connectionId: Id,
          displayName: ConnectionLabelSchema,
        }),
      )
      .output(ConnectionSchema),
    revoke: oc.input(z.object({ connectionId: Id })).output(z.object({ ok: z.literal(true) })),
    /** Tools the connected provider exposes. Read-only; no per-tool allowlist yet. */
    tools: oc
      .input(z.object({ connectorId: z.string(), provider: z.string() }))
      .output(z.array(AppPermissionToolSchema)),
  },
  /** External messaging surface: link state, group channels, agent connections. */
  messaging: {
    installations: {
      list: oc.output(MessagingInstallationsStatusSchema),
      /** Connects to the chosen bot's Space; without one, to the first bot in the current Space. */
      start: oc.input(z.object({ botId: Id.optional() })).output(z.object({ url: z.string() })),
      complete: oc
        .input(z.object({ state: z.string().max(64), code: z.string().max(4096) }))
        .output(z.object({ ok: z.literal(true) })),
      remove: oc.input(z.object({ id: Id })).output(z.object({ ok: z.literal(true) })),
      /** Answer in the workspace as another of the owner's bots in its Space. */
      setBot: oc.input(z.object({ id: Id, botId: Id })).output(z.object({ ok: z.literal(true) })),
    },
    status: oc
      .input(z.object({ includeLinkableBots: z.boolean().optional() }).optional())
      .output(MessagingStatusSchema),
    link: {
      /** Issue a short-lived code the user sends to the line from a chat app. */
      start: oc.input(z.object({ botId: Id })).output(
        z.object({
          code: z.string(),
          expiresAt: z.string(),
          /** Others share the bot's Space, so they can read the chats this link brings in. */
          shared: z.boolean().optional(),
        }),
      ),
    },
    identities: {
      setBot: oc
        .input(z.object({ identityId: Id, botId: Id }))
        .output(MessagingLinkedIdentitySchema),
      unlink: oc.input(z.object({ identityId: Id })).output(z.object({ ok: z.literal(true) })),
    },
    channels: {
      list: oc.output(z.array(MessagingChannelMembershipSchema)),
      // Addressed by membership, not channel: one user can have two linked
      // chat apps in the same group, and each answers for its own agent.
      respond: oc
        .input(z.object({ membershipId: Id, accept: z.boolean() }))
        .output(MessagingChannelMembershipSchema),
      leave: oc.input(z.object({ membershipId: Id })).output(z.object({ ok: z.literal(true) })),
    },
    connections: {
      list: oc.output(z.array(MessagingAgentConnectionSchema)),
      respond: oc
        .input(z.object({ connectionId: Id, accept: z.boolean() }))
        .output(MessagingAgentConnectionSchema),
      revoke: oc.input(z.object({ connectionId: Id })).output(z.object({ ok: z.literal(true) })),
    },
    /** User-owned BYO Linq connections (iMessage/SMS and WhatsApp). */
    personal: {
      list: oc.output(
        z.object({
          available: z.boolean(),
          connections: z.array(PersonalLinqConnectionSchema),
        }),
      ),
      prepare: oc
        .input(z.object({ provider: PersonalLinqProviderSchema }))
        .output(z.object({ id: z.string(), webhookUrl: z.string() })),
      save: oc
        .input(
          z.object({
            id: z.string().optional(),
            provider: PersonalLinqProviderSchema,
            botId: Id,
            apiKey: z.string().trim().min(1).max(16_384),
            signingSecret: z.string().trim().min(1).max(16_384),
            phoneNumber: z.string().trim().min(1).max(64),
            allowedMarkets: z.union([z.string(), z.array(z.string())]).optional(),
          }),
        )
        .output(PersonalLinqConnectionSchema),
      remove: oc.input(z.object({ id: Id })).output(z.object({ ok: z.literal(true) })),
    },
    /** Server admins and messaging managers: live DB-backed deployment messaging configuration (no .env edits or restarts). */
    deployment: {
      list: oc.output(
        z.object({
          available: z.boolean(),
          providers: z.array(DeploymentMessagingProviderSchema),
        }),
      ),
      save: oc
        .input(
          z.object({
            provider: z.string().trim().min(1).max(64),
            config: z.record(z.string(), z.unknown()),
          }),
        )
        .output(DeploymentMessagingProviderSchema),
      setEnabled: oc
        .input(
          z.object({
            provider: z.string().trim().min(1).max(64),
            enabled: z.boolean(),
          }),
        )
        .output(DeploymentMessagingProviderSchema),
      remove: oc
        .input(z.object({ provider: z.string().trim().min(1).max(64) }))
        .output(z.object({ ok: z.literal(true) })),
    },
  },
  approvalRules: {
    list: oc.input(settingsScopeInput.optional()).output(z.array(ActionApprovalRuleSchema)),
    effective: oc.input(z.object({})).output(
      z.object({
        target: EffectiveApprovalTargetSchema,
        rules: z.array(ActionApprovalRuleSchema),
        mode: ApprovalModeSchema,
        awayMode: ApprovalModeSchema.optional(),
      }),
    ),
    set: oc
      .input(
        approvalWriteInput
          .extend({
            effect: z.enum(["always_allow", "require_approval", "deny"]),
            matchKind: z.enum(["tool", "connector", "site", "connection_tool", "command"]),
            matchValue: z.string().trim().min(1),
          })
          .refine(
            ({ matchKind, matchValue }) =>
              matchKind !== "connection_tool" || Boolean(parseConnectionToolRuleValue(matchValue)),
            { path: ["matchValue"], error: "Invalid connection tool" },
          )
          .refine(
            ({ matchKind, matchValue }) =>
              matchKind !== "command" || isValidCommandRuleValue(matchValue),
            { path: ["matchValue"], error: "Invalid shell command rule" },
          ),
      )
      .output(ActionApprovalRuleSchema),
    remove: oc
      .input(approvalWriteInput.extend({ id: Id }))
      .output(z.object({ ok: z.literal(true) })),
  },
  /**
   * Sites the signed-in user opens from chat links without the external-link prompt, in every
   * space. The server computes each site from a link; bot fetches never read this list.
   */
  trustedLinkSites: {
    list: oc.output(z.array(z.string())),
    trust: oc
      .input(z.object({ url: z.string().min(1).max(8192) }))
      .output(z.object({ site: z.string() })),
    remove: oc
      .input(z.object({ site: z.string().min(1).max(253).refine(hasNoNulByte, NO_NUL_MESSAGE) }))
      .output(z.object({ ok: z.literal(true) })),
  },
  autoReview: {
    get: oc.input(settingsScopeInput.optional()).output(ActionAutoReviewSettingsSchema),
    set: oc
      .input(
        approvalWriteInput.extend({
          mode: ApprovalModeSchema.optional(),
          awayMode: ApprovalModeSchema.optional(),
          enabled: z.boolean().optional(),
          skipApprovals: z.boolean().optional(),
        }),
      )
      .output(ActionAutoReviewSettingsSchema),
  },
};
