import { isBackgroundRunTrigger } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { hasVoiceForMessages, voiceMessageRequestedByOwner } from "./voice-message.js";

/** The voice tools a run offers. Both spend the person's own voice provider. */
export async function voiceToolsForRun(
  deps: { prisma: PrismaClient; phoneCallsEnabled?: boolean; artifacts?: unknown },
  run: { trigger: string; userId: string; spaceId: string },
  bot: { userId: string; voiceId?: string | null },
  source: {
    ownerStartedRun: boolean;
    messagingChannelRun: boolean;
    externalConversation: boolean;
    disabledBuiltinTools: ReadonlySet<string>;
  },
) {
  return {
    // A call rings the bot's own person in its own app chat, and only once they set up a voice
    // provider; other members of a shared Space reach it by message for now.
    phoneCallsEnabled:
      Boolean(deps.phoneCallsEnabled) &&
      run.userId === bot.userId &&
      !source.externalConversation &&
      Boolean(
        await deps.prisma.userVoiceCredential.findFirst({
          where: { userId: run.userId },
          select: { id: true },
        }),
      ),
    // A recording is posted as an attachment, so it needs the artifact store.
    voiceMessagesEnabled:
      Boolean(deps.artifacts) &&
      !isBackgroundRunTrigger(run.trigger) &&
      voiceMessageRequestedByOwner(run.trigger, source) &&
      !source.disabledBuiltinTools.has("voice_message") &&
      (await hasVoiceForMessages(
        deps.prisma,
        { userId: run.userId, spaceId: run.spaceId },
        bot.voiceId,
      )),
  };
}
