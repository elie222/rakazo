import type { RealtimeVoiceSession, RealtimeVoiceSessionRequest } from "@rakazo/adapter-kit";
import type { PhoneCallOwner } from "@rakazo/adapters";
import { runAsTenant } from "@rakazo/db";
import type { VoiceDeps } from "../calls/voice.js";
import {
  loadDefaultVoiceCredential,
  voiceContext,
  voiceProviderFor,
  withVoiceConnection,
} from "../calls/voice.js";
import { hasCredentialVoiceConsent } from "../voice/credential-consent.js";

/**
 * Opens the call agent's live session on the owner's own voice connection. Phone calls never use
 * the deployment's voice, and need the owner's consent to send that provider both directions.
 */
export async function openPhoneCallRealtime(
  deps: VoiceDeps,
  owner: PhoneCallOwner,
  request: Omit<RealtimeVoiceSessionRequest, "apiKey">,
): Promise<RealtimeVoiceSession> {
  const actor = { userId: owner.userId, spaceId: owner.spaceId };
  return runAsTenant(actor, async () => {
    const loaded = await loadDefaultVoiceCredential(deps, actor, undefined, request.signal);
    if (!loaded || loaded.deployment) throw new Error("No voice connection of the user's own");
    const { provider: providerId } = loaded.cred;
    const consents = await Promise.all(
      (["synthesize", "transcribe"] as const).map((operation) =>
        hasCredentialVoiceConsent(deps.prisma, actor, providerId, loaded.apiKey, operation),
      ),
    );
    if (!consents.every(Boolean)) throw new Error("The user has not allowed this voice provider");
    const provider = await voiceProviderFor(deps, providerId);
    if (!provider.openRealtimeSession) throw new Error("The voice provider has no live sessions");
    return withVoiceConnection(providerId, loaded.linked, () =>
      provider.openRealtimeSession!(
        { ...request, apiKey: loaded.apiKey, voiceId: request.voiceId ?? loaded.cred.voiceId },
        voiceContext(actor, request.signal),
      ),
    );
  });
}
