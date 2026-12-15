import * as z from "zod";
import { ComputerModeSchema } from "../computers/computer.js";
import { ConversationModeSchema, Id, ReplyModeSchema, ThinkingLevelSchema } from "../ids.js";
import { TEAM_CHAT_RULES_MAX_LENGTH } from "../threads/external-conversations.js";
import { BotSettingsValuesSchema } from "../threads/message-blocks.js";
import { AGENT_SECRET_NAME_PATTERN } from "./agent-secret-name.js";
import {
  BOT_AVATAR_VALUE_MAX_LENGTH,
  BotAvatarSetSchema,
  BotAvatarValueSchema,
} from "./bot-avatar.js";
import { MemoryScopeSchema } from "./bot-memory.js";
import { DisabledBuiltinToolsSchema } from "./builtin-tools.js";

/** The spawn key of the bot a new account starts with. */
export const FIRST_BOT_SPAWN_KEY = "onboarding:first";

export const AgentSecretSchema = z.object({
  id: Id,
  name: z.string().regex(AGENT_SECRET_NAME_PATTERN),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AgentSecret = z.infer<typeof AgentSecretSchema>;

export const AgentSecretInputSchema = z.object({
  name: z.string().trim().regex(AGENT_SECRET_NAME_PATTERN),
  value: z.string().min(1).max(16_384),
});

const BotAccessSchema = z.enum(["space", "selected"]);
export type BotAccess = z.infer<typeof BotAccessSchema>;

const BotMemberRoleSchema = z.enum(["editor", "user"]);
export type BotMemberRole = z.infer<typeof BotMemberRoleSchema>;

const BotRestrictReasonSchema = z.enum(["in_group_chat", "team_computer"]);
export type BotRestrictReason = z.infer<typeof BotRestrictReasonSchema>;

const BotAccessPersonSchema = z.object({
  userId: Id,
  name: z.string(),
  email: z.string(),
  image: z.string().nullable().optional(),
});

const BotAccessMemberSchema = BotAccessPersonSchema.extend({
  role: BotMemberRoleSchema,
});

const BotAccessOwnerSchema = BotAccessPersonSchema.extend({
  isBotOwner: z.boolean(),
  isSpaceOwner: z.boolean(),
});

export const BotAccessDetailsSchema = z.object({
  botId: Id,
  access: BotAccessSchema,
  spaceRole: BotMemberRoleSchema,
  members: z.array(BotAccessMemberSchema),
  owners: z.array(BotAccessOwnerSchema),
  spaceMembers: z.array(BotAccessPersonSchema),
  canRestrictReason: BotRestrictReasonSchema.nullable(),
  updatedAt: z.string(),
});
export type BotAccessDetails = z.infer<typeof BotAccessDetailsSchema>;

export const SetBotAccessInput = z.object({
  botId: Id,
  access: BotAccessSchema,
  spaceRole: BotMemberRoleSchema.optional(),
  members: z
    .array(
      z.object({
        userId: Id,
        role: BotMemberRoleSchema,
      }),
    )
    .optional(),
  expectedUpdatedAt: z.string().optional(),
});
export type SetBotAccessInput = z.infer<typeof SetBotAccessInput>;

export const InstructionVersionSchema = z.object({
  id: Id,
  instructions: z.string(),
  reason: z.string(),
  createdAt: z.string(),
});

export const BotSchema = z.object({
  meetingsEnabled: z.boolean().optional(),
  id: Id,
  spaceId: Id,
  /** The member who made the bot; only they can share it as a template. */
  ownerId: Id.optional(),
  name: z.string(),
  /** Always empty; installed mobile apps still read it. */
  title: z.string(),
  description: z.string(),
  instructions: z.string(),
  instructionHistory: z.array(InstructionVersionSchema).optional(),
  color: z.string(),
  avatarSet: BotAvatarSetSchema.optional(),
  avatarSetPinned: z.boolean().optional(),
  defaultAvatarSet: BotAvatarSetSchema.optional(),
  /**
   * The viewer's own setting, the inverse of `muted`; installed apps still read it.
   * compat-shim(after v0.30.0)
   */
  notifyOnFinish: z.boolean(),
  /** The viewer muted this bot's chat: no pushes or alerts for its news. */
  muted: z.boolean().optional(),
  pinned: z.boolean(),
  sectionId: Id.nullable(),
  archivedAt: z.string().nullable(),
  unread: z.boolean(),
  /** Hidden from the viewer's chat list until then; past, the chat has just woken. */
  snoozedUntil: z.string().nullable().optional(),
  parentBotId: Id.nullable(),
  memoryScope: MemoryScopeSchema.nullable(),
  threadId: Id,
  preview: z.string(),
  status: z.string(),
  threadStatus: z.string().optional(),
  runErrorId: Id.nullable().default(null),
  computerMode: ComputerModeSchema,
  updatedAt: z.string(),
  createdAt: z.string(),
  voiceId: z.string().nullable(),
  autoSpeak: z.boolean(),
  modelProvider: z.string().nullable(),
  modelId: z.string().nullable(),
  /** The connection the model runs on, when its owner picked one. */
  modelCredentialId: Id.nullable().optional(),
  thinkingLevel: ThinkingLevelSchema.nullable(),
  teamChatAmbientEnabled: z.boolean(),
  teamChatRules: z.string(),
  crossSpaceCommunication: z.boolean().optional(),
  dailyCheckIns: z.boolean().optional(),
  fleetManagement: z.boolean().default(true),
  replyMode: ReplyModeSchema.default("chat"),
  conversationMode: ConversationModeSchema.default("shared"),
  /** "space": every Space member can reach the bot. "selected": bot owner, Space owners, and bot_members. */
  access: BotAccessSchema.optional(),
  /** The viewer may switch conversationMode: the bot's creator or a Space owner. */
  canChangeConversationMode: z.boolean().optional(),
  /** The viewer may edit bot settings, tools, secrets, computer, and routines. */
  canEdit: z.boolean().optional(),
  /** The viewer may manage sharing, archive, or delete the bot (bot owner or Space owner). */
  canManageAccess: z.boolean().optional(),
  disabledBuiltinTools: z.array(z.string()).default([]),
  webhookConfigured: z.boolean(),
  /** Present when created with an idempotency key (e.g. onboarding:first). */
  spawnKey: z.string().nullable(),
  /** The bot is ringing the user right now. */
  incomingCall: z
    .object({
      callId: z.string(),
      reason: z.string(),
      opening: z.string(),
      expiresAt: z.string(),
    })
    .nullable()
    .optional(),
});
export const ListedBotSchema = BotSchema.omit({ instructionHistory: true });
export type ListedBot = z.infer<typeof ListedBotSchema>;

export type Bot = z.infer<typeof BotSchema>;

/** The caller identity and request needed by every incoming-call surface. */
export const IncomingBotCallSchema = BotSchema.pick({
  id: true,
  spaceId: true,
  name: true,
  color: true,
  avatarSet: true,
}).extend({
  incomingCall: BotSchema.shape.incomingCall.unwrap().unwrap(),
  /** The chat the bot rings from; a call answered there ends once the bot moves its owner. */
  threadId: Id.optional(),
});
export type IncomingBotCall = z.infer<typeof IncomingBotCallSchema>;

export const ReorderBotsInput = z.object({
  botIds: z
    .array(Id)
    .min(1)
    .refine((ids) => new Set(ids).size === ids.length, { error: "botIds must be distinct" }),
  expectedBotIds: z.array(Id).optional(),
});
export type ReorderBotsInput = z.infer<typeof ReorderBotsInput>;

export const BOT_SECTION_NAME_MAX_LENGTH = 60;
export const BotSectionName = z.string().trim().min(1).max(BOT_SECTION_NAME_MAX_LENGTH);

export const BotSectionSchema = z.object({
  id: Id,
  name: z.string(),
  position: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type BotSection = z.infer<typeof BotSectionSchema>;

export const BOT_NAME_MAX_LENGTH = 80;
export const BOT_DESCRIPTION_MAX_LENGTH = 4000;
export const BOT_INSTRUCTIONS_MAX_LENGTH = 20000;

export const AVATAR_DESIGNER_PREFIX = "avatar-designer:";

export const CreateBotInput = z.object({
  /** Optional reserved identity so a creation preview uses the final bot seed. */
  id: z
    .string()
    .regex(/^c[a-z0-9]{24}$/)
    .optional(),
  name: z.string().trim().min(1).max(BOT_NAME_MAX_LENGTH),
  description: z.string().max(BOT_DESCRIPTION_MAX_LENGTH).default(""),
  instructions: z.string().max(BOT_INSTRUCTIONS_MAX_LENGTH).default(""),
  /** Whether the Space's members hear from the bot until each mutes or unmutes it. */
  notifyOnFinish: z.boolean().default(true),
  dailyCheckIns: z.boolean().optional(),
  fleetManagement: z.boolean().optional(),
  color: BotAvatarValueSchema.optional(),
  /** Ignored: a new bot takes its owner's set. Older apps still send one. */
  avatarSet: BotAvatarSetSchema.optional(),
  /** Organic body family (0-9); the server picks a matching id unless one is reserved. */
  avatarFamily: z.number().int().min(0).max(9).optional(),
  /** Unset follows the deployment's default computer. */
  computerMode: ComputerModeSchema.optional(),
  /** Idempotency key within a space (unique with spaceId). */
  spawnKey: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .refine((key) => !key.startsWith(AVATAR_DESIGNER_PREFIX))
    .optional(),
  conversationMode: ConversationModeSchema.optional(),
});
export type CreateBotInput = z.infer<typeof CreateBotInput>;

export const UpdateBotInput = z
  .object({
    botId: Id,
    name: z.string().trim().min(1).max(BOT_NAME_MAX_LENGTH).optional(),
    description: z.string().trim().max(BOT_DESCRIPTION_MAX_LENGTH).optional(),
    instructions: z.string().trim().max(BOT_INSTRUCTIONS_MAX_LENGTH).optional(),
    expectedInstructions: z.string().max(BOT_INSTRUCTIONS_MAX_LENGTH).optional(),
    /** Ignored; installed mobile apps may still send it. */
    selfUpdateInstructions: z.boolean().optional(),
    /**
     * Unmutes (true) or mutes (false) the bot's chat for the caller, like `threads.mute`. A value
     * that matches the caller's current setting records nothing.
     * compat-shim(after v0.30.0)
     */
    notifyOnFinish: z.boolean().optional(),
    color: BotAvatarValueSchema.optional(),
    /** The exact stored value the avatar editor opened, including older encodings. */
    expectedColor: z.string().max(BOT_AVATAR_VALUE_MAX_LENGTH).optional(),
    expectedAvatarSet: BotAvatarSetSchema.optional(),
    followDefaultAvatarSet: z.boolean().optional(),
    avatarSet: BotAvatarSetSchema.optional(),
    pinned: z.boolean().optional(),
    memoryScope: MemoryScopeSchema.nullable().optional(),
    sectionId: Id.nullable().optional(),
    voiceId: z.string().max(120).nullable().optional(),
    autoSpeak: z.boolean().optional(),
    modelProvider: z.string().trim().min(1).max(80).nullable().optional(),
    modelId: z.string().trim().min(1).max(200).nullable().optional(),
    /** The connection to run the model on; a model change without it clears the pin. */
    modelCredentialId: Id.nullable().optional(),
    thinkingLevel: ThinkingLevelSchema.nullable().optional(),
    teamChatAmbientEnabled: z.boolean().optional(),
    teamChatRules: z.string().max(TEAM_CHAT_RULES_MAX_LENGTH).optional(),
    crossSpaceCommunication: z.boolean().optional(),
    dailyCheckIns: z.boolean().optional(),
    fleetManagement: z.boolean().optional(),
    replyMode: ReplyModeSchema.optional(),
    conversationMode: ConversationModeSchema.optional(),
    disabledBuiltinTools: DisabledBuiltinToolsSchema.optional(),
    /** Replace the disabled tools only while this set still holds. */
    expectedDisabledBuiltinTools: DisabledBuiltinToolsSchema.optional(),
    /** Write only while these settings still hold, as an undo does. */
    expectedSettings: BotSettingsValuesSchema.optional(),
  })
  .superRefine((value, ctx) => {
    const providerProvided = value.modelProvider !== undefined;
    const modelProvided = value.modelId !== undefined;
    if (value.modelCredentialId && !value.modelProvider) {
      ctx.addIssue({
        code: "custom",
        message: "A model connection needs its model",
        path: ["modelCredentialId"],
      });
      return;
    }
    if (!providerProvided && !modelProvided) return;
    // Reject partial shapes like `{ modelId: null }` (provider omitted) so a
    // clear cannot succeed without updating both persisted fields.
    if (providerProvided !== modelProvided) {
      ctx.addIssue({
        code: "custom",
        message: "Model provider and model id must both be set or both cleared",
        path: ["modelId"],
      });
      return;
    }
    const bothNull = value.modelProvider === null && value.modelId === null;
    const bothSet = Boolean(value.modelProvider) && Boolean(value.modelId);
    if (!bothNull && !bothSet) {
      ctx.addIssue({
        code: "custom",
        message: "Model provider and model id must both be set or both cleared",
        path: ["modelId"],
      });
    }
  });
export type UpdateBotInput = z.infer<typeof UpdateBotInput>;
