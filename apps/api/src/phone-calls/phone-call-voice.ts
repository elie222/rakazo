import type { RealtimeVoiceSession, RealtimeVoiceSessionRequest } from "@rakazo/adapter-kit";
import type { PhoneCallOwner } from "@rakazo/adapters";
import { voiceCatalogEntry } from "@rakazo/adapters";
import { runAsTenant } from "@rakazo/db";
import type { VoiceDeps } from "../calls/voice.js";
import {
  loadDefaultVoiceCredential,
  voiceContext,
  voiceProviderFor,
  withVoiceConnection,
} from "../calls/voice.js";

/** Opens the call agent's live session on the owner's own voice connection, never the deployment's. */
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
    if (voiceCatalogEntry(providerId)?.realtimeOnly) {
      throw new Error("The voice provider only supports calls in the app");
    }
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
