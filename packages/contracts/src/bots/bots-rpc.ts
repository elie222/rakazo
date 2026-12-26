import { oc } from "@orpc/contract";
import * as z from "zod";
import { BrowserEgressSettings } from "../computers/browser-egress.js";
import { ComputerModeSchema } from "../computers/computer.js";
import { Id, MemoryScope } from "../ids.js";
import {
  AgentImportCreateInput,
  AgentImportGroupsInput,
  AgentImportManyInput,
  AgentImportPlanSchema,
  AgentImportPreviewInput,
} from "../integrations/agent-import.js";
import {
  AgentImportSetupStateInput,
  AgentImportSetupStateSchema,
} from "../integrations/agent-import-setup.js";
import { VaultImportInput, VaultImportResult } from "../integrations/vault-import.js";
import { MemoryProviderDescriptorSchema } from "../models/provider-settings.js";
import { botId } from "../rpc/inputs.js";
import { SettingsScopeSchema, settingsScopeInput } from "../settings-scope.js";
import { GroupSchema } from "../spaces/groups.js";
import { SpaceMemoryConfigSchema } from "../spaces/space.js";
import {
  AgentSecretInputSchema,
  AgentSecretSchema,
  BotAccessDetailsSchema,
  BotSchema,
  BotSectionName,
  BotSectionSchema,
  CreateBotInput,
  ListedBotSchema,
  ReorderBotsInput,
  SetBotAccessInput,
} from "./bot.js";
import {
  BotEmailAddressesSchema,
  BotEmailAddressSchema,
  BotEmailNameSchema,
  BotEmailRecipientSchema,
} from "./bot-email.js";
import {
  MemoryDocumentSchema,
  MemoryPromptBudgetSchema,
  MemoryScopeSchema,
  MemorySuggestionListSchema,
  ReviewMemorySuggestionInput,
} from "./bot-memory.js";
import {
  BotSecretMetadata,
  BotSecretPutInput,
  StoredBotSecretName,
  VAULT_ACTIVITY_LIMIT,
  VaultBotSchema,
  VaultListInput,
  VaultPutInput,
  VaultRevealed,
  VaultRevealInput,
  VaultUse,
} from "./bot-secrets.js";
import {
  BotTemplateListingSchema,
  BotTemplateShareSchema,
  BotTemplateShareStatusSchema,
  BotTemplateSharingSchema,
  CreateBotFromTemplateInput,
  CreateBotFromTemplateOutput,
  ReviewBotTemplateShareInput,
  ShareBotTemplateInput,
} from "./bot-template.js";
import { credentialProvidersContract } from "./external-credentials.js";
import {
  CreateScratchpadItemInput,
  ScratchpadItemSchema,
  ScratchpadItemStatusSchema,
  ScratchpadItemTitle,
} from "./scratchpad.js";
import { UpdateBotInput } from "./update-bot.js";

const memoryConnectionVersion = z.string().regex(/^[a-f0-9]{64}$/);

export const botsRpc = {
  bots: {
    list: oc.output(z.array(ListedBotSchema)),
    listArchived: oc.output(z.array(ListedBotSchema)),
    get: oc.input(botId).output(BotSchema),
    create: oc.input(CreateBotInput).output(BotSchema),
    importPreview: oc.input(AgentImportPreviewInput).output(AgentImportPlanSchema),
    importCreate: oc.input(AgentImportCreateInput).output(BotSchema),
    /** In input order; one agent that cannot be created does not stop the others. */
    importMany: oc.input(AgentImportManyInput).output(
      z.array(
        z.union([
          z.object({ bot: BotSchema }),
          /** `data` is what the same refusal carries from `importCreate`, such as its reason. */
          z.object({ error: z.string(), data: z.record(z.string(), z.unknown()).optional() }),
        ]),
      ),
    ),
    /** Restores groups from an export in input order; one refused group does not stop the others. */
    importGroups: oc
      .input(AgentImportGroupsInput)
      .output(
        z.array(
          z.union([
            z.object({ group: GroupSchema }),
            z.object({ error: z.string(), data: z.record(z.string(), z.unknown()).optional() }),
          ]),
        ),
      ),
    importSetupState: oc.input(AgentImportSetupStateInput).output(AgentImportSetupStateSchema),
    templates: oc.output(z.array(BotTemplateListingSchema)),
    createFromTemplate: oc.input(CreateBotFromTemplateInput).output(CreateBotFromTemplateOutput),
    templateSharing: oc.input(botId).output(BotTemplateSharingSchema),
    /** Asks this server's admins to list the bot's configuration as a template. */
    shareTemplate: oc.input(ShareBotTemplateInput).output(BotTemplateShareSchema),
    /** Withdraws a request and takes any listed version down; copies already made stay. */
    unshareTemplate: oc.input(botId).output(z.object({ ok: z.literal(true) })),
    /** Admins only. */
    templateShares: oc
      .input(z.object({ status: BotTemplateShareStatusSchema.default("pending") }))
      .output(z.array(BotTemplateShareSchema)),
    /** Admins only. */
    reviewTemplateShare: oc.input(ReviewBotTemplateShareInput).output(BotTemplateShareSchema),
    duplicate: oc.input(botId).output(BotSchema),
    reorder: oc.input(ReorderBotsInput).output(z.object({ ok: z.literal(true) })),
    update: oc.input(UpdateBotInput).output(BotSchema),
    getAccess: oc.input(botId).output(BotAccessDetailsSchema),
    distribute: oc
      .input(z.object({ botId: Id, userId: Id, expectedUpdatedAt: z.string() }))
      .output(BotAccessDetailsSchema),
    setAccess: oc.input(SetBotAccessInput).output(BotAccessDetailsSchema),
    restoreInstructions: oc
      .input(
        z.object({
          botId: Id,
          versionId: Id,
          expectedInstructions: z.string(),
          undo: z.boolean().optional(),
        }),
      )
      .output(BotSchema),
    setComputer: oc.input(z.object({ botId: Id, mode: ComputerModeSchema })).output(BotSchema),
    browserEgress: oc
      .input(botId)
      .output(z.object({ available: z.boolean(), setting: BrowserEgressSettings.nullable() })),
    clearBrowserEgress: oc.input(botId).output(z.null()),
    archive: oc.input(botId).output(z.object({ ok: z.literal(true) })),
    restore: oc.input(botId).output(z.object({ ok: z.literal(true) })),
    remove: oc
      .input(z.object({ botId: Id, deleteMemories: z.boolean().default(false) }))
      // Optional for clients talking to older servers; current servers return committed group IDs.
      .output(
        z.object({
          ok: z.literal(true),
          removedGroupIds: z.array(Id).optional(),
          alreadyRemoved: z.boolean().optional(),
        }),
      ),
    /** Groups this delete removes because fewer than two active bots would remain. */
    removePreview: oc.input(botId).output(z.array(z.object({ id: Id, name: z.string() }))),
    setEmailRecipient: oc
      .input(botId.extend({ address: BotEmailRecipientSchema, allow: z.boolean() }))
      .output(z.array(BotEmailRecipientSchema)),
    emailAddress: oc.input(botId).output(BotEmailAddressSchema),
    emailAddresses: oc.output(BotEmailAddressesSchema),
    claimEmailAddress: oc
      .input(z.object({ botId: Id, name: BotEmailNameSchema }))
      .output(z.object({ address: z.string() })),
    rotateWebhookSecret: oc.input(botId).output(
      z.object({
        secret: z.string(),
        path: z.string(),
        webhookConfigured: z.literal(true),
      }),
    ),
    /** Makes the bot's webhook key if it has none; `secret` is set only when this call made it. */
    ensureWebhookSecret: oc.input(botId).output(
      z.object({
        secret: z.string().optional(),
        path: z.string(),
        webhookConfigured: z.literal(true),
      }),
    ),
    revealWebhookSecret: oc
      .input(botId)
      // `url` and `githubUrl` are set when the deployment publishes its webhooks at a public address.
      .output(
        z.object({
          secret: z.string(),
          url: z.string().optional(),
          githubUrl: z.string().optional(),
        }),
      ),
  },
  botSections: {
    list: oc.output(z.array(BotSectionSchema)),
    create: oc
      .input(
        z
          .object({
            botId: Id.optional(),
            groupId: Id.optional(),
            name: BotSectionName,
          })
          .superRefine((input, ctx) => {
            if (input.botId && input.groupId) {
              ctx.addIssue({
                code: "custom",
                message: "Provide at most one of botId or groupId",
                path: ["botId"],
              });
            }
          }),
      )
      .output(BotSectionSchema),
    update: oc.input(z.object({ sectionId: Id, name: BotSectionName })).output(BotSectionSchema),
    remove: oc.input(z.object({ sectionId: Id })).output(
      z.object({
        id: Id,
        releasedBots: z.number().int().nonnegative(),
        releasedGroups: z.number().int().nonnegative(),
      }),
    ),
  },
  memory: {
    list: oc
      .input(z.object({ botId: Id.optional(), scope: MemoryScope.optional() }))
      .output(z.array(MemoryDocumentSchema)),
    budget: oc.input(z.object({ botId: Id })).output(MemoryPromptBudgetSchema),
    update: oc
      .input(
        z.object({
          documentId: Id,
          content: z.string(),
          expectedRevision: z.number().int().positive().optional(),
        }),
      )
      .output(MemoryDocumentSchema),
    remove: oc.input(z.object({ documentId: Id })).output(z.object({ ok: z.literal(true) })),
    /** Team learnings a private bot suggested, for its reviewers and each proposer's own. */
    suggestions: oc.input(z.object({ botId: Id })).output(MemorySuggestionListSchema),
    /** Approving writes the learning, or the reviewer's edit of it, into the bot's memory. */
    reviewSuggestion: oc
      .input(ReviewMemorySuggestionInput)
      .output(z.object({ ok: z.literal(true) })),
    exportMarkdown: oc.input(z.object({ botId: Id.optional() })).output(z.string()),
    resendMissedTurns: oc
      .input(z.object({ scope: SettingsScopeSchema, token: memoryConnectionVersion }))
      .output(z.object({ ok: z.literal(true) })),
    providerConfig: oc
      .input(settingsScopeInput.optional())
      .output(SpaceMemoryConfigSchema.nullable()),
    /** The providers a Space can connect, with the settings form each one asks for. */
    providers: oc.output(z.array(MemoryProviderDescriptorSchema)),
    connectProvider: oc
      .input(
        settingsScopeInput.extend({
          provider: z.string().min(1),
          settings: z.record(z.string(), z.string()),
          credentials: z.record(z.string(), z.string()),
          defaultMemoryScope: MemoryScopeSchema.default("isolated"),
          expectedEmpty: z.literal(true).optional(),
        }),
      )
      .output(SpaceMemoryConfigSchema),
    setDefaultScope: oc
      .input(
        settingsScopeInput.extend({
          defaultMemoryScope: MemoryScopeSchema,
          expectedConnection: memoryConnectionVersion.optional(),
        }),
      )
      .output(SpaceMemoryConfigSchema),
    /** Change a connected provider's settings; credentials left out keep the stored ones. */
    updateProvider: oc
      .input(
        settingsScopeInput.extend({
          settings: z.record(z.string(), z.string()),
          credentials: z.record(z.string(), z.string()).default({}),
          expectedConnection: memoryConnectionVersion.optional(),
        }),
      )
      .output(SpaceMemoryConfigSchema),
    disconnectProvider: oc
      .input(
        settingsScopeInput
          .extend({ expectedConnection: memoryConnectionVersion.optional() })
          .optional(),
      )
      .output(z.object({ ok: z.literal(true) })),
  },
  scratchpad: {
    list: oc
      .input(
        z.object({
          botId: Id,
          status: ScratchpadItemStatusSchema.optional(),
          includeDone: z.boolean().optional(),
        }),
      )
      .output(z.array(ScratchpadItemSchema)),
    create: oc.input(CreateScratchpadItemInput).output(ScratchpadItemSchema),
    update: oc
      .input(
        z.object({
          itemId: Id,
          title: ScratchpadItemTitle.optional(),
          status: ScratchpadItemStatusSchema.optional(),
          notes: z.string().max(4_000).optional(),
        }),
      )
      .output(ScratchpadItemSchema),
    remove: oc.input(z.object({ itemId: Id })).output(z.object({ ok: z.literal(true) })),
  },
  agentSecrets: {
    list: oc.output(z.array(AgentSecretSchema)),
    put: oc.input(AgentSecretInputSchema).output(AgentSecretSchema),
    remove: oc.input(z.object({ id: Id })).output(z.object({ ok: z.literal(true) })),
  },
  vault: {
    list: oc.input(VaultListInput.optional()).output(z.array(BotSecretMetadata)),
    /** The bots an account item can be limited to, in every Space that uses the account vault. */
    bots: oc.output(z.array(VaultBotSchema)),
    put: oc.input(VaultPutInput).output(BotSecretMetadata),
    /** Needs a recent identity confirmation on this session (IDENTITY_CONFIRMATION_REQUIRED). */
    reveal: oc.input(VaultRevealInput).output(VaultRevealed),
    import: oc.input(VaultImportInput).output(VaultImportResult),
    activity: oc
      .input(settingsScopeInput.extend({ name: StoredBotSecretName }))
      .output(z.array(VaultUse).max(VAULT_ACTIVITY_LIMIT)),
    remove: oc
      .input(settingsScopeInput.extend({ name: StoredBotSecretName }))
      .output(z.object({ ok: z.literal(true), removed: z.boolean() })),
  },
  credentialProviders: credentialProvidersContract,
  botAvatars: {
    /** Whether the member's bots can make images. */
    generation: oc.output(
      z.object({ available: z.boolean(), canCreateDesigner: z.boolean().optional() }),
    ),
    /** Creates a bot, with no intro, that the person asks for a matching picture for every bot in the space. */
    createDesigner: oc
      .input(z.object({ requestId: z.uuid().optional() }).optional())
      .output(BotSchema),
  },
  /** The vault this Space uses, for apps that predate it. The bot only checks access. */
  botSecrets: {
    list: oc.input(z.object({ botId: Id })).output(z.array(BotSecretMetadata)),
    put: oc.input(BotSecretPutInput).output(BotSecretMetadata),
    remove: oc
      .input(z.object({ botId: Id, name: StoredBotSecretName }))
      .output(z.object({ ok: z.literal(true), removed: z.boolean() })),
  },
};
