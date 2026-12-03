import { aiRecipient, voiceTranscriptionEndpoint } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { AI_CONSENT_REQUIRED, AI_DISCLOSURE_VERSION } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";

export async function requireCredentialTranscriptionConsent(
  prisma: Pick<PrismaClient, "aiDataConsent">,
  actor: Pick<Actor, "userId" | "spaceId">,
  provider: string,
  credential: string,
): Promise<void> {
  const recipient = aiRecipient({
    provider,
    use: "voice",
    baseUrl: voiceTranscriptionEndpoint(provider, credential),
  });
  if (!recipient) return;
  const allowed = await prisma.aiDataConsent.findFirst({
    where: {
      userId: actor.userId,
      spaceId: actor.spaceId,
      version: AI_DISCLOSURE_VERSION,
      recipientKey: recipient.key,
    },
    select: { recipientKey: true },
  });
  if (!allowed) throw new ClientError("FORBIDDEN", AI_CONSENT_REQUIRED, "AI_CONSENT_REQUIRED");
}
