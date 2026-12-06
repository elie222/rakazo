import type { Actor } from "@rakazo/contracts";
import { AI_DISCLOSURE_VERSION } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { aiRecipient } from "../models/ai-consent.js";
import { voiceEndpoint } from "./voice-factory.js";

/** Whether the person allowed their own voice connection to receive this operation's data. */
export async function hasCredentialVoiceConsent(
  prisma: Pick<PrismaClient, "aiDataConsent">,
  actor: Pick<Actor, "userId" | "spaceId">,
  provider: string,
  credential: string,
  operation: "synthesize" | "transcribe" = "transcribe",
): Promise<boolean> {
  const recipient = aiRecipient({
    provider,
    use: "voice",
    baseUrl: voiceEndpoint(provider, credential, operation),
  });
  if (!recipient) return true;
  const allowed = await prisma.aiDataConsent.findFirst({
    where: {
      userId: actor.userId,
      spaceId: actor.spaceId,
      version: AI_DISCLOSURE_VERSION,
      recipientKey: recipient.key,
    },
    select: { recipientKey: true },
  });
  return Boolean(allowed);
}
