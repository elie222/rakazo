import type { UpdateBotInput } from "@rakazo/contracts";

/** The shared bot fields a settings save writes; the caller's own mute is not one of them. */
export function botUpdateData(
  input: UpdateBotInput,
  resolved: {
    avatarSet: UpdateBotInput["avatarSet"];
    avatarSetPinned?: boolean;
    /** Only a model that changed is written; a resend of the same one is not. */
    modelPatch?: {
      modelProvider: string | null;
      modelId: string | null;
      modelCredentialId: string | null;
    };
    thinkingLevel?: UpdateBotInput["thinkingLevel"];
  },
) {
  return {
    name: input.name,
    description: input.description,
    instructions: input.instructions,
    color: input.color,
    avatarSet: resolved.avatarSet,
    avatarSetPinned: resolved.avatarSetPinned,
    pinned: input.pinned,
    memoryScope: input.memoryScope,
    sectionId: input.sectionId,
    voiceId: input.voiceId,
    autoSpeak: input.autoSpeak,
    ...resolved.modelPatch,
    thinkingLevel: resolved.thinkingLevel,
    ...(input.teamChatAmbientEnabled !== undefined
      ? { teamChatAmbientEnabled: input.teamChatAmbientEnabled }
      : {}),
    ...(input.teamChatRules !== undefined ? { teamChatRules: input.teamChatRules } : {}),
    ...(input.crossSpaceCommunication !== undefined
      ? { crossSpaceCommunication: input.crossSpaceCommunication }
      : {}),
    ...(input.dailyCheckIns !== undefined ? { dailyCheckIns: input.dailyCheckIns } : {}),
    ...(input.fleetManagement !== undefined ? { fleetManagement: input.fleetManagement } : {}),
    ...(input.replyMode !== undefined ? { replyMode: input.replyMode } : {}),
    ...(input.disabledBuiltinTools !== undefined
      ? { disabledBuiltinTools: input.disabledBuiltinTools }
      : {}),
  };
}
