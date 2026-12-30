import { requireAssistantConnection } from "@rakazo/adapters";
import type { Actor, UpdateBotInput } from "@rakazo/contracts";
import { assistantConnectionMode } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { botChatMutedFor } from "@rakazo/db";
import { lockMcpAssignments } from "../integrations/mcp-approval.js";
import { assertLocalAssistantChat } from "../threads/thread-external-chat.js";

export function externalChatChange(
  input: UpdateBotInput,
  localAssistantChat: boolean | undefined,
  actor: Actor,
) {
  if (input.externalChatId === null) return null;
  if (input.externalChatId && input.externalChatRevision !== undefined) {
    assertLocalAssistantChat(localAssistantChat);
    return {
      id: input.externalChatId,
      revision: input.externalChatRevision,
      lockAssignments: (tx: Prisma.TransactionClient) => lockMcpAssignments(tx, actor),
      verify: requireAssistantConnection,
    };
  }
}

export function writesBotSettings(input: UpdateBotInput, data: ReturnType<typeof botUpdateData>) {
  return (
    input.externalChatId !== undefined ||
    input.isPrimary !== undefined ||
    input.proactiveEnabled !== undefined ||
    input.expectedInstructions !== undefined ||
    input.expectedSettings !== undefined ||
    input.expectedColor !== undefined ||
    input.expectedAvatarSet !== undefined ||
    input.expectedDisabledBuiltinTools !== undefined ||
    Object.values(data).some((value) => value !== undefined)
  );
}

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
    /** Only a mode that changed is written; a resend of the same one is not. */
    conversationMode?: UpdateBotInput["conversationMode"];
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
    speakInInternalMeetings: input.speakInInternalMeetings,
    speakInExternalMeetings: input.speakInExternalMeetings,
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
    ...(resolved.conversationMode !== undefined
      ? { conversationMode: resolved.conversationMode }
      : {}),
    ...(input.disabledBuiltinTools !== undefined
      ? { disabledBuiltinTools: input.disabledBuiltinTools }
      : {}),
    ...(input.allSkills !== undefined ? { allSkills: input.allSkills } : {}),
    ...(input.allowedSkillIds !== undefined
      ? { allowedSkillIds: [...new Set(input.allowedSkillIds)] }
      : {}),
  };
}

/**
 * The caller's own mute for a save, when this save really changes it. Installed apps resend the
 * switch with every settings save, and an unchanged value must not become an explicit choice.
 */
export async function ownMuteWrite(
  prisma: PrismaClient,
  input: { botId: string; userId: string },
  existing: { notifyOnFinish: boolean },
  notifyOnFinish: boolean | undefined,
): Promise<{ userId: string; notify: boolean } | undefined> {
  if (notifyOnFinish === undefined) return undefined;
  const muted = await botChatMutedFor(prisma, input, existing);
  if (notifyOnFinish === !muted) return undefined;
  return { userId: input.userId, notify: notifyOnFinish };
}

/** Whether a shared bot update should broadcast `bot.updated` to open clients. */
export function shouldEmitBotUpdated(
  input: UpdateBotInput,
  profileLabelsChanged: boolean,
  modeChange: boolean,
): boolean {
  return (
    input.externalChatId !== undefined ||
    input.isPrimary !== undefined ||
    input.proactiveEnabled !== undefined ||
    profileLabelsChanged ||
    input.expectedSettings !== undefined ||
    input.dailyCheckIns !== undefined ||
    input.speakInInternalMeetings !== undefined ||
    input.speakInExternalMeetings !== undefined ||
    input.replyMode !== undefined ||
    input.allSkills !== undefined ||
    input.allowedSkillIds !== undefined ||
    modeChange
  );
}

export async function copyBotMcpAssignments(
  prisma: PrismaClient,
  actor: Pick<Actor, "spaceId" | "userId">,
  sourceBotId: string,
  targetBotId: string,
) {
  const assignments = await prisma.botMcpServer.findMany({
    where: { botId: sourceBotId, spaceId: actor.spaceId, userId: actor.userId },
    select: {
      serverId: true,
      allowAllTools: true,
      allowedTools: true,
      server: { select: { transport: true, endpoint: true } },
    },
  });
  const copyable = assignments.filter(({ server }) => !assistantConnectionMode(server));
  if (!copyable.length) return;
  await prisma.botMcpServer.createMany({
    data: copyable.map((assignment) => ({
      spaceId: actor.spaceId,
      userId: actor.userId,
      botId: targetBotId,
      serverId: assignment.serverId,
      allowAllTools: assignment.allowAllTools,
      allowedTools: assignment.allowedTools as Prisma.InputJsonValue,
    })),
  });
}

/** The model settings this save must still match, when it changes the model or its level. */
export function expectedModelFor(
  existing: {
    modelProvider: string | null;
    modelId: string | null;
    modelCredentialId?: string | null;
    thinkingLevel: string | null;
  },
  changesModel: boolean,
) {
  if (!changesModel) return undefined;
  return {
    modelProvider: existing.modelProvider,
    modelId: existing.modelId,
    modelCredentialId: existing.modelCredentialId ?? null,
    thinkingLevel: existing.thinkingLevel,
  };
}
