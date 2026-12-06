import { createHash } from "node:crypto";
import type { AdapterContext, SpeechClip } from "@rakazo/adapter-kit";
import {
  attachmentExtensionForMimeType,
  BACKGROUND_HELPER_TRIGGER,
  HELPER_RESULT_TRIGGER,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { findDefaultVoiceCredential } from "@rakazo/db";
import { hasCredentialVoiceConsent } from "./voice-consent.js";
import { isVoiceProviderId } from "./voice-factory.js";
import { VoiceProviderRefusedError } from "./voice-http.js";
import type { DefaultVoiceDeps } from "./voice-model-connection.js";
import { loadDefaultVoice, withVoiceConnection } from "./voice-model-connection.js";

type VoiceScope = { userId: string; spaceId: string };

type SpokenVoiceMessage =
  | { clip: SpeechClip; provider: string }
  | { missing: "connection" | "voice" | "consent" };

/**
 * Speaking spends the person's own voice provider without an approval card, so only their own
 * words may ask for it: their app chat or call, or their own messaging-app chat. Never another
 * bot, a routine, a webhook, a helper or its result, or someone else in a shared chat. Hanging up
 * a call starts a run with no new words from them, and its reply is written.
 */
export function voiceMessageRequestedByOwner(
  trigger: string,
  source: { ownerStartedRun: boolean; messagingChannelRun: boolean },
): boolean {
  if (source.messagingChannelRun) return false;
  // An owner-started run includes a routine, whose prompt they wrote earlier, and a hang-up. A
  // helper and its result inherit the owner's chat, but their prompt comes from the parent run.
  // None carries new words from them.
  if (
    trigger === "routine" ||
    trigger === "call_end" ||
    trigger === BACKGROUND_HELPER_TRIGGER ||
    trigger === HELPER_RESULT_TRIGGER
  )
    return false;
  return source.ownerStartedRun || trigger === "messaging";
}

/** The bot's own voice, else the one the person chose for their default connection here. */
function chosenVoice(botVoiceId: string | null | undefined, connectionVoiceId: string) {
  return botVoiceId || connectionVoiceId;
}

/** Whether the person can speak here: a usable default connection with its key, and a voice. */
export async function hasVoiceForMessages(
  prisma: PrismaClient,
  scope: VoiceScope,
  botVoiceId: string | null | undefined,
): Promise<boolean> {
  const credential = await findDefaultVoiceCredential(prisma, scope);
  if (
    !credential ||
    !isVoiceProviderId(credential.provider) ||
    !chosenVoice(botVoiceId, credential.voiceId)
  )
    return false;
  const keys = await prisma.secret.count({
    where: { id: credential.secretId, userId: scope.userId, spaceId: null },
  });
  return keys > 0;
}

/**
 * Speaks `text` with the person's default voice connection here, in the bot's voice when it has
 * one. Otherwise says what is missing: the connection (or its key), a chosen voice, or their OK
 * to send text to that connection, which speaking in the app asks for too.
 *
 * A bot's voice is saved without the provider it came from, so after the person switches provider
 * it can name a voice the new one lacks. When the provider refuses the request outright, the
 * connection's own voice is tried once. A rate limit, the account, an outage, a lost connection or
 * an unreadable reply is not retried: the first attempt may already be billed.
 */
export async function speakVoiceMessage(
  deps: DefaultVoiceDeps,
  scope: VoiceScope,
  input: { text: string; botVoiceId: string | null | undefined },
  context: AdapterContext,
): Promise<SpokenVoiceMessage> {
  const voice = await loadDefaultVoice(deps, scope, context.signal);
  if (!voice) return { missing: "connection" };
  const voiceId = chosenVoice(input.botVoiceId, voice.credential.voiceId);
  if (!voiceId) return { missing: "voice" };
  if (
    !(await hasCredentialVoiceConsent(
      deps.prisma,
      scope,
      voice.credential.provider,
      voice.apiKey,
      "synthesize",
    ))
  )
    return { missing: "consent" };
  const speak = (inVoice: string) =>
    voice.provider.synthesize(
      {
        text: input.text,
        voiceId: inVoice,
        apiKey: voice.apiKey,
        model: voice.credential.speechModel || undefined,
        signal: context.signal,
      },
      context,
    );
  const fallback = voice.credential.voiceId;
  const clip = await withVoiceConnection(voice.credential.provider, voice.linked, async () => {
    try {
      return await speak(voiceId);
    } catch (error) {
      if (
        !fallback ||
        fallback === voiceId ||
        !(error instanceof VoiceProviderRefusedError) ||
        error.status === 429 ||
        context.signal.aborted
      )
        throw error;
      return speak(fallback);
    }
  });
  return { clip, provider: voice.credential.provider };
}

/**
 * A recording's file name: its own per call, so two recordings are two files rather than versions
 * of one, and the same for a retried attempt of that call.
 */
export function voiceMessageFileName(callId: string, mimeType: string): string {
  const id = createHash("sha256").update(callId).digest("hex").slice(0, 8);
  return `voice-message-${id}${attachmentExtensionForMimeType(mimeType) || ".mp3"}`;
}
