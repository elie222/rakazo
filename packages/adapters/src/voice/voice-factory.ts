import type { VoiceProvider, VoiceUsage } from "@rakazo/adapter-kit";
import type { VoiceCatalogEntry } from "@rakazo/contracts";
import type { VoiceConnectionFields, VoiceProviderOptions } from "./voice-provider-descriptor.js";
import type { VoiceProviderId } from "./voice-providers.js";
import { knownVoiceProvider, voiceProviders } from "./voice-providers.js";

export function listVoiceCatalog(options: VoiceProviderOptions = {}): VoiceCatalogEntry[] {
  return Object.entries(voiceProviders).flatMap(([id, provider]) =>
    (provider.available?.() ?? true) && (provider.listed?.(options) ?? true)
      ? [{ id, ...provider.catalog }]
      : [],
  );
}

export function defaultLiveRate(id: string) {
  return knownVoiceProvider(id)?.liveRate;
}

export function voiceCatalogEntry(id: string): VoiceCatalogEntry | undefined {
  const provider = knownVoiceProvider(id);
  return provider && { id, ...provider.catalog };
}

/** The model provider whose connection can authenticate this one: its own unless it names another. */
export function voiceModelProvider(id: string): string {
  return voiceCatalogEntry(id)?.modelProvider ?? id;
}

/** The model provider whose connection calls on this model use instead of the voice connection. */
export function voiceCallModelProvider(
  provider: string,
  realtimeModel: string | null | undefined,
): string | undefined {
  const models = voiceCatalogEntry(provider)?.realtimeModels;
  return models?.find(({ id }) => id === realtimeModel)?.modelProvider;
}

export function voiceProviderHasModelScopedVoices(id: string): boolean {
  return Boolean(knownVoiceProvider(id)?.modelScopedVoices);
}

export function isVoiceProviderId(value: string): value is VoiceProviderId {
  const provider = knownVoiceProvider(value);
  return !!provider && (provider.available?.() ?? true);
}

export function createVoiceProvider(
  kind: string,
  options: VoiceProviderOptions = {},
): VoiceProvider {
  if (isVoiceProviderId(kind)) return voiceProviders[kind].create(options);
  throw new Error(
    `Unknown voice provider "${kind}". Use ${Object.keys(voiceProviders).filter(isVoiceProviderId).join(" | ")}.`,
  );
}

export class NoVoiceConfigured extends Error {
  readonly reason: "key" | "voice" | "transcription";

  constructor(reason: NoVoiceConfigured["reason"]) {
    super(
      reason === "key"
        ? "Connect a voice provider in Voice settings."
        : reason === "transcription"
          ? "Choose a connection with transcription enabled in Voice settings."
          : "Pick a voice in Voice settings.",
    );
    this.reason = reason;
    this.name = "NoVoiceConfigured";
  }
}

export { isSpeechModelId, MAX_SPEAK_CHARS } from "./voice-http.js";
export const MAX_TRANSCRIBE_BYTES = 8 * 1024 * 1024;

export function voiceDeploymentModelSupported(
  provider: string,
  model: string,
  operation: "synthesize" | "transcribe" = "synthesize",
): boolean {
  const definition = knownVoiceProvider(provider);
  const fixed =
    operation === "synthesize" ? definition?.synthesisModel : definition?.transcriptionModel;
  return !!definition && (!fixed || fixed === model);
}

/** Endpoint fields must affect dispatch whenever consent uses them to identify a recipient. */
export function voiceDeploymentConnectionSupported(
  provider: string,
  connection: VoiceConnectionFields,
  options: VoiceProviderOptions = {},
): boolean {
  const definition = knownVoiceProvider(provider);
  if (!definition || (connection.sttApiKey !== undefined && !connection.sttBaseUrl)) return false;
  // A person's own plan is not the server's to lend.
  if (definition.catalog.modelProvider) return false;
  if (connection.realtimeModel !== undefined && !definition.customRealtime) return false;
  if (definition.customEndpoints) {
    if (!connection.baseUrl) return false;
  } else if (
    [connection.baseUrl, connection.sttBaseUrl, connection.sttApiKey].some(
      (value) => value !== undefined,
    )
  ) {
    return false;
  }
  definition.validateConnection?.(connection, options);
  return true;
}

/** Undefined requires explicit operator acceptance of manual cost reconciliation. */
export function voiceTranscriptionUsageUnit(
  provider: string,
  model: string,
): VoiceUsage["unit"] | undefined {
  return knownVoiceProvider(provider)?.transcriptionUsageUnit?.(model);
}
