import {
  isListedPrivateModelHost,
  isPrivateOpenAiCompatibleHostname,
  loopbackOnHost,
  OPENAI_COMPATIBLE_VOICE_PROVIDER_ID,
  parseOpenAiCompatibleVoiceSecret,
  probeOpenAiCompatibleModels,
} from "@rakazo/adapters";
import type { Actor, RpcInput, RpcOutput } from "@rakazo/contracts";
import type { VoiceDeps } from "./voice.js";
import {
  loadVoiceCredential,
  voiceContext,
  voiceCredentialPlaintext,
  voiceProviderFor,
} from "./voice.js";

type Discovery = RpcInput<"voice/discover">;

/** Apply the same endpoint policy and key inheritance as Connect, one role at a time. */
export function voiceDiscoveryTarget(
  input: Discovery,
  previousPlaintext?: string,
  allowPrivateEndpoint?: boolean,
) {
  const transcription = input.list === "transcription";
  const plaintext = voiceCredentialPlaintext({
    provider: OPENAI_COMPATIBLE_VOICE_PROVIDER_ID,
    baseUrl: input.baseUrl,
    plaintext: transcription ? "" : (input.apiKey ?? ""),
    sttBaseUrl: transcription ? input.baseUrl : "",
    sttApiKey: transcription ? input.apiKey : undefined,
    ttsModel: input.ttsModel,
    previousPlaintext,
    allowPrivateEndpoint,
  });
  const secret = parseOpenAiCompatibleVoiceSecret(plaintext);
  return {
    plaintext,
    baseUrl: secret.baseUrl,
    apiKey: transcription ? secret.sttApiKey : secret.apiKey,
  };
}

export async function discoverVoice(
  deps: VoiceDeps,
  actor: Actor,
  input: Discovery,
  signal?: AbortSignal,
): Promise<RpcOutput<"voice/discover">> {
  const id = OPENAI_COMPATIBLE_VOICE_PROVIDER_ID;
  const saved = input.credentialId
    ? await loadVoiceCredential(deps, actor, id, undefined, signal)
    : null;
  const previous =
    saved && "id" in saved.cred && saved.cred.id === input.credentialId ? saved.apiKey : undefined;
  const allowPrivate = deps.env?.mcpAllowPrivateEndpoint === true;
  const { plaintext, baseUrl, apiKey } = voiceDiscoveryTarget(input, previous, allowPrivate);
  // Draft URLs trigger automatic requests before Connect. Require explicit approval for the
  // private host the transport will actually contact, including Docker's loopback mapping.
  const url = new URL(baseUrl);
  if (
    isPrivateOpenAiCompatibleHostname(url.hostname) &&
    !isListedPrivateModelHost(loopbackOnHost(url).hostname)
  ) {
    return { models: [], voices: [] };
  }
  const context = voiceContext(actor, signal);
  try {
    if (input.list === "voices") {
      const provider = await voiceProviderFor(deps, id);
      const voices = await provider.listVoices(plaintext, context, { confirmedOnly: true });
      return { voices, models: [] };
    }
    const models = await probeOpenAiCompatibleModels({ baseUrl, apiKey }, undefined, signal, {
      allowPrivate,
    });
    return { models, voices: [] };
  } catch {
    // Discovery is optional. Never expose a provider's response body in errors.
    signal?.throwIfAborted();
    return { models: [], voices: [] };
  }
}
