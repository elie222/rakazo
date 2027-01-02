import type { SecretStore } from "@rakazo/adapter-kit";
import { VoiceAccountError } from "@rakazo/adapter-kit";
import { ClientError, deadlineSignal, isTimeoutError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { findDefaultVoiceCredential, runAsTenant } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { realtimeUpgradeRefusal } from "../voice/realtime-ws.js";
import { VoiceProviderRefusedError, VoiceProviderUnavailableError } from "../voice/voice-http.js";
import { resolveVoiceKey } from "../voice/voice-model-connection.js";
import { knownVoiceProvider } from "../voice/voice-providers.js";
import { CALL_AGENT_TOOLS } from "./call-agent.tool-definition.js";
import type { PhoneCallActor } from "./phone-call-service.js";

class PhoneVoiceRefusal extends ClientError {}

export function phoneVoiceFailure(error: unknown): string {
  if (error instanceof PhoneVoiceRefusal) return error.message;
  if (error instanceof VoiceAccountError) {
    return error.code === "VOICE_OUT_OF_CREDIT"
      ? "Add credit to the voice provider account before calling."
      : "Check the voice connection and its realtime access before calling.";
  }
  if (realtimeUpgradeRefusal(error) === "refused")
    return "The voice provider refused the call. Check its realtime settings.";
  if (
    error instanceof VoiceProviderUnavailableError ||
    error instanceof VoiceProviderRefusedError ||
    isTimeoutError(error)
  )
    return "Live voice is temporarily unavailable. Try calling again later.";
  getLogger().warn("phone_call.voice_check_failed", {
    reason: error instanceof Error ? error.name : "unknown",
  });
  return "Could not check the voice connection. Try again later.";
}

/** Checks the caller's voice connection before a number is bought; a refusal is returned. */
export async function phoneVoiceRefusal(
  checkVoice: (owner: PhoneCallActor, signal: AbortSignal) => Promise<void>,
  owner: PhoneCallActor,
  signal: AbortSignal,
): Promise<{ error: string } | undefined> {
  signal.throwIfAborted();
  try {
    await checkVoice({ userId: owner.userId, spaceId: owner.spaceId }, signal);
  } catch (error) {
    signal.throwIfAborted();
    return { error: phoneVoiceFailure(error) };
  }
  signal.throwIfAborted();
  return undefined;
}

/** Only after approval, verify separately gated realtime access without sending caller data. */
export function checkPhoneVoice(
  prisma: PrismaClient,
  secretStore: SecretStore,
  owner: PhoneCallActor,
  runSignal: AbortSignal,
) {
  return runAsTenant(owner, async () => {
    const credential = await findDefaultVoiceCredential(prisma, owner);
    if (!credential)
      throw new PhoneVoiceRefusal("BAD_REQUEST", "Connect a voice provider before calling.");
    const definition = knownVoiceProvider(credential.provider);
    if (!definition?.catalog.realtime)
      throw new PhoneVoiceRefusal(
        "BAD_REQUEST",
        "Choose a voice provider that supports live calls.",
      );
    if (!definition.checkRealtimeBeforeDial) return;
    const secret = await prisma.secret.findFirst({
      where: { id: credential.secretId, userId: owner.userId, spaceId: null },
    });
    if (!secret)
      throw new PhoneVoiceRefusal("BAD_REQUEST", "Reconnect the voice provider before calling.");
    const signal = deadlineSignal(20_000, runSignal);
    const plaintext = await secretStore.load(secret.ciphertext, { recordId: secret.id, signal });
    const apiKey = await resolveVoiceKey(
      { prisma, secretStore },
      owner,
      credential.provider,
      plaintext,
      signal,
    );
    const provider = definition.create({});
    if (!provider.openRealtimeSession)
      throw new PhoneVoiceRefusal(
        "BAD_REQUEST",
        "Choose a voice provider that supports live calls.",
      );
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
    signal.throwIfAborted();
  });
}
