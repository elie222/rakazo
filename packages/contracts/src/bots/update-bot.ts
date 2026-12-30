import * as z from "zod";
import { ConversationModeSchema, Id, ReplyModeSchema, ThinkingLevelSchema } from "../ids.js";
import { TEAM_CHAT_RULES_MAX_LENGTH } from "../threads/external-conversations.js";
import { BotSettingsValuesSchema } from "../threads/message-blocks.js";
import {
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_INSTRUCTIONS_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
} from "./bot.js";
import {
  BOT_AVATAR_VALUE_MAX_LENGTH,
  BotAvatarSetSchema,
  BotAvatarValueSchema,
} from "./bot-avatar.js";
import { MemoryScopeSchema } from "./bot-memory.js";
import { DisabledBuiltinToolsSchema } from "./builtin-tools.js";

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
     * that matches the caller's current setting records nothing; installed apps still send it.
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
    speakInInternalMeetings: z.boolean().optional(),
    speakInExternalMeetings: z.boolean().optional(),
    modelProvider: z.string().trim().min(1).max(80).nullable().optional(),
    modelId: z.string().trim().min(1).max(200).nullable().optional(),
    /** The connection to run the model on; a model change without it clears the pin. */
    modelCredentialId: Id.nullable().optional(),
    externalChatId: Id.nullable().optional(),
    externalChatRevision: z.int().min(1).max(2_147_483_647).optional(),
    thinkingLevel: ThinkingLevelSchema.nullable().optional(),
    teamChatAmbientEnabled: z.boolean().optional(),
    teamChatRules: z.string().max(TEAM_CHAT_RULES_MAX_LENGTH).optional(),
    crossSpaceCommunication: z.boolean().optional(),
    dailyCheckIns: z.boolean().optional(),
    isPrimary: z.boolean().optional(),
    proactiveEnabled: z.boolean().optional(),
    fleetManagement: z.boolean().optional(),
    replyMode: ReplyModeSchema.optional(),
    conversationMode: ConversationModeSchema.optional(),
    disabledBuiltinTools: DisabledBuiltinToolsSchema.optional(),
    /** Replace the disabled tools only while this set still holds. */
    expectedDisabledBuiltinTools: DisabledBuiltinToolsSchema.optional(),
    allSkills: z.boolean().optional(),
    allowedSkillIds: z.array(z.string().trim().min(1).max(120)).max(200).optional(),
    /** Write only while these settings still hold, as an undo does. */
    expectedSettings: BotSettingsValuesSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if ((typeof value.externalChatId === "string") !== (value.externalChatRevision !== undefined)) {
      ctx.addIssue({
        code: "custom",
        message: "Select an assistant chat and its current connection revision together",
        path: ["externalChatRevision"],
      });
    }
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
