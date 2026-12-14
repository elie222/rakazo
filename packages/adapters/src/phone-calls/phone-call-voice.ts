import type { SecretStore } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { findDefaultVoiceCredential, runAsTenant } from "@rakazo/db";
import { hasCredentialVoiceConsent } from "../voice/credential-consent.js";
import { resolveVoiceKey } from "../voice/voice-model-connection.js";
import { knownVoiceProvider } from "../voice/voice-providers.js";
import { CALL_AGENT_TOOLS } from "./call-agent.tool-definition.js";
import type { PhoneCallActor } from "./phone-call-service.js";

/** Only after approval, verify separately gated realtime access without sending caller data. */
export function checkPhoneVoice(
  prisma: PrismaClient,
  secretStore: SecretStore,
  owner: PhoneCallActor,
) {
  return runAsTenant(owner, async () => {
    const credential = await findDefaultVoiceCredential(prisma, owner);
    if (!credential) throw new Error("No default voice connection");
    const definition = knownVoiceProvider(credential.provider);
    if (!definition?.catalog.realtime) throw new Error("Live voice unavailable");
    if (!definition.checkRealtimeBeforeDial) return;
    const secret = await prisma.secret.findFirst({
      where: { id: credential.secretId, userId: owner.userId, spaceId: null },
    });
    if (!secret) throw new Error("Missing voice credential");
    const signal = AbortSignal.timeout(20_000);
    const plaintext = await secretStore.load(secret.ciphertext, secret.id);
    const apiKey = await resolveVoiceKey(
      { prisma, secretStore },
      owner,
      credential.provider,
      plaintext,
      signal,
    );
    const allowed = await Promise.all(
      (["synthesize", "transcribe"] as const).map((operation) =>
        hasCredentialVoiceConsent(prisma, owner, credential.provider, apiKey, operation),
      ),
    );
    if (!allowed.every(Boolean)) throw new Error("Voice sharing not allowed");
    const provider = definition.create({});
    if (!provider.openRealtimeSession) throw new Error("Live voice unavailable");
    const session = await provider.openRealtimeSession(
      {
        apiKey,
        voiceId: credential.voiceId,
        instructions: "",
        tools: CALL_AGENT_TOOLS,
        audioFormat: "pcmu_8k",
        onEvent: () => {},
        signal,
      },
      { ...owner, operationId: "voice", traceId: "voice", signal },
    );
    await session.close();
  });
}
