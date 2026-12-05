import { isBackgroundRunTrigger } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { findDefaultVoiceCredential } from "@rakazo/db";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import { createVoiceProvider, isVoiceProviderId } from "../voice/voice-factory.js";

/**
 * Which phone call tools a run is offered. Calls belong to the owner's own app chat, never a
 * group or a channel; reading one is also offered in the wake after it ends, and placing one
 * needs a run the owner started and a voice connection that can hold a live conversation.
 */
export async function phoneCallToolAccess(
  deps: Pick<ExecutorDeps, "phoneCalls" | "prisma">,
  run: { userId: string; spaceId: string; trigger: string },
  parts: {
    records: {
      bot: { userId: string };
      conversationThread: { groupId: string | null; externalConversationId: string | null };
      nonOwnerChatRun: boolean;
    };
    capabilities: { ownerStartedRun: boolean; voiceCall: boolean };
  },
): Promise<{ readPhoneCallsEnabled: boolean; placeCallsEnabled: boolean }> {
  const { bot, conversationThread: thread, nonOwnerChatRun } = parts.records;
  const readPhoneCallsEnabled =
    Boolean(deps.phoneCalls?.enabled(run.spaceId)) &&
    run.userId === bot.userId &&
    !thread.groupId &&
    !thread.externalConversationId &&
    !nonOwnerChatRun &&
    !isBackgroundRunTrigger(run.trigger);
  return {
    readPhoneCallsEnabled,
    placeCallsEnabled:
      readPhoneCallsEnabled &&
      parts.capabilities.ownerStartedRun &&
      !parts.capabilities.voiceCall &&
      (await realtimeVoiceReady(deps.prisma, run)),
  };
}

async function realtimeVoiceReady(
  prisma: PrismaClient,
  owner: { userId: string; spaceId: string },
): Promise<boolean> {
  const credential = await findDefaultVoiceCredential(prisma, {
    userId: owner.userId,
    spaceId: owner.spaceId,
  });
  if (!credential || !isVoiceProviderId(credential.provider)) return false;
  return createVoiceProvider(credential.provider).describe().capabilities.realtime === true;
}
