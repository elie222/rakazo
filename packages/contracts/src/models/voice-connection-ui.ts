import { ConnectionSetupError } from "../integrations/connection-setup-error.js";
import { OPENAI_COMPATIBLE_PROVIDER_ID } from "./model-connections.js";
import { normalizeOpenAiCompatibleBaseUrl } from "./openai-compatible-ui.js";
import type { VoiceCatalogEntry, VoiceCredential, VoiceStatus } from "./voice.js";
import { MIN_VOICE_API_KEY_LENGTH } from "./voice.js";

const CONNECTION_FIELDS = [
  "speechModel",
  "speechConnectionId",
  "baseUrl",
  "ttsModel",
  "transcriptionEnabled",
  "sttModel",
  "sttBaseUrl",
  "transcriptionVocabulary",
] as const;

export type VoiceDraftField = "voiceId" | (typeof CONNECTION_FIELDS)[number];
type VoiceConnectionDraft = Record<
  | Exclude<(typeof CONNECTION_FIELDS)[number], "transcriptionVocabulary" | "transcriptionEnabled">
  | "apiKey"
  | "sttApiKey",
  string
> & { transcriptionVocabulary: string | undefined; transcriptionEnabled: boolean };

/** Older catalogs omit the endpoint flag on the built-in server connection. */
export function voiceUsesServerEndpoint(entry: VoiceCatalogEntry | undefined) {
  return entry?.serverEndpoint ?? entry?.id === OPENAI_COMPATIBLE_PROVIDER_ID;
}

export function voiceConnectionInput(
  entry: VoiceCatalogEntry,
  draft: VoiceConnectionDraft,
  edited: ReadonlySet<VoiceDraftField>,
  voiceId: string,
  modelCredentialId?: string,
) {
  const server = voiceUsesServerEndpoint(entry);
  if (server && draft.speechConnectionId) {
    return {
      provider: entry.id,
      modelCredentialId: draft.speechConnectionId,
      apiKey: "",
      ttsModel: draft.ttsModel.trim() || undefined,
      transcriptionEnabled: false,
      ...(voiceId ? { voiceId } : {}),
    };
  }
  const speechOnly = entry.optionalTranscription && !draft.transcriptionEnabled;
  return {
    provider: entry.id,
    apiKey: modelCredentialId ? "" : draft.apiKey.trim(),
    ...(modelCredentialId ? { modelCredentialId } : {}),
    // The server drops this voice when the address or speech model really changed.
    voiceId: voiceId || undefined,
    ...(entry.speechModel ? { speechModel: draft.speechModel.trim() } : {}),
    ...(server
      ? {
          baseUrl: draft.baseUrl.trim(),
          ttsModel: draft.ttsModel.trim() || undefined,
          // A reconnect can recreate a deleted credential. Always carry an opt-out.
          ...(speechOnly || (entry.optionalTranscription && edited.has("transcriptionEnabled"))
            ? { transcriptionEnabled: draft.transcriptionEnabled }
            : {}),
        }
      : {}),
    ...(server && !speechOnly
      ? {
          sttModel: draft.sttModel.trim() || undefined,
          ...(entry.transcriptionVocabulary && edited.has("transcriptionVocabulary")
            ? { transcriptionVocabulary: draft.transcriptionVocabulary }
            : {}),
          sttBaseUrl: draft.sttBaseUrl.trim(),
          sttApiKey: draft.sttApiKey.trim(),
        }
      : {}),
  };
}

export function remainingVoiceDraftEdits(
  edited: ReadonlySet<VoiceDraftField>,
  sent: VoiceConnectionDraft,
  current: VoiceConnectionDraft,
): Set<VoiceDraftField> {
  const remaining = new Set(edited);
  for (const field of CONNECTION_FIELDS) {
    if (current[field] === sent[field]) remaining.delete(field);
  }
  // Keep new keys and vocabulary with the endpoints they were entered for.
  const vocabularyChanged = current.transcriptionVocabulary !== sent.transcriptionVocabulary;
  if (vocabularyChanged || current.apiKey !== sent.apiKey) remaining.add("baseUrl");
  if (vocabularyChanged || current.sttApiKey !== sent.sttApiKey) remaining.add("sttBaseUrl");
  return remaining;
}

/** Offers a Models connection or sign-in and omits the connection that already serves voice. */
export function voiceConnectionForm(input: {
  entry:
    | Pick<
        VoiceCatalogEntry,
        | "id"
        | "keyless"
        | "serverEndpoint"
        | "modelConnectionOnly"
        | "modelConnections"
        | "modelSignIn"
        | "speechConnections"
      >
    | undefined;
  credential:
    | (Pick<VoiceCredential, "hasKey" | "modelCredentialId"> &
        Partial<Pick<VoiceCredential, "endpoint">>)
    | undefined;
  apiKey: string;
  baseUrl: string;
  speechConnectionId?: string;
}): {
  linked: boolean;
  /** The key form can be sent. */
  canConnect: boolean;
  serverEndpoint: boolean;
  minKeyLength: number;
  modelConnections: { id: string; label: string }[];
  modelSignIn: string | undefined;
} {
  const typedKey = input.apiKey.trim();
  const serverEndpoint = input.entry?.serverEndpoint ?? Boolean(input.credential?.endpoint);
  const minKeyLength = input.entry?.keyless || serverEndpoint ? 0 : MIN_VOICE_API_KEY_LENGTH;
  const canConnect =
    !input.entry?.modelConnectionOnly &&
    (serverEndpoint && input.speechConnectionId
      ? Boolean(
          input.entry?.speechConnections?.some((choice) => choice.id === input.speechConnectionId),
        )
      : Boolean(input.entry?.keyless) ||
        (serverEndpoint ? Boolean(input.baseUrl.trim()) : typedKey.length >= minKeyLength));
  const choices = input.entry?.modelConnections ?? [];
  const bound = input.credential?.modelCredentialId;
  const linked =
    input.credential?.hasKey === false &&
    (bound ? choices.some((choice) => choice.id === bound) : choices.length > 0);
  let modelConnections = choices;
  if (linked && bound) modelConnections = choices.filter((choice) => choice.id !== bound);
  // A legacy link uses the preferred connection, so offer explicit choices if there are several.
  if (linked && !bound && choices.length === 1) modelConnections = [];
  return {
    linked,
    canConnect,
    serverEndpoint,
    minKeyLength,
    modelConnections,
    modelSignIn: choices.length ? undefined : input.entry?.modelSignIn,
  };
}

/** The saved vocabulary belongs to the server that receives the recording. */
export function savedVoiceTranscriptionVocabulary(
  credential:
    | Pick<VoiceCredential, "endpoint" | "sttEndpoint" | "transcriptionVocabulary">
    | undefined,
  baseUrl: string,
  sttBaseUrl: string,
): string {
  if (!credential?.transcriptionVocabulary) return "";
  const savedEndpoint = credential.sttEndpoint || credential.endpoint;
  try {
    return normalizeOpenAiCompatibleBaseUrl(sttBaseUrl.trim() || baseUrl) === savedEndpoint
      ? credential.transcriptionVocabulary
      : "";
  } catch (error) {
    // The user may still be typing the address.
    if (error instanceof ConnectionSetupError) return "";
    throw error;
  }
}

/**
 * The request for a provider's voices. Only a provider that marks its standard voices is asked
 * to filter, so every other provider keeps one request and one cached list.
 */
export function voiceListInput(
  catalog: VoiceCatalogEntry[],
  provider: string,
  scope: "account" | "space",
  standardOnly: boolean,
) {
  const filters =
    standardOnly && catalog.some((entry) => entry.id === provider && entry.standardVoices);
  return { provider, scope, ...(filters ? { standardOnly: true } : {}) };
}

export const INCLUDED_VOICE = "included";

/** The active connection can differ from the provider whose setup form is open. */
export function activeVoiceProvider(status: VoiceStatus | null): string {
  return status?.included === "active" ? INCLUDED_VOICE : (status?.provider ?? "");
}

export function selectVoiceProvider(
  catalog: VoiceCatalogEntry[],
  status: VoiceStatus,
  credentials: VoiceCredential[],
  ...preferred: (string | undefined)[]
): string {
  for (const id of preferred) {
    if (id === INCLUDED_VOICE && status.included) return id;
    if (id && catalog.some((entry) => entry.id === id)) return id;
  }
  const active = activeVoiceProvider(status);
  if (active === INCLUDED_VOICE || catalog.some((entry) => entry.id === active)) return active;
  // A saved voice needs an explicit selection to activate it, even when listed first.
  const first = catalog[0]?.id;
  return credentials.some((entry) => entry.provider === first && entry.voiceId)
    ? ""
    : (first ?? "");
}

export function voiceProviderSelection(
  provider: string,
  status: VoiceStatus | null,
  credential: VoiceCredential | undefined,
  scope: "account" | "space",
) {
  if (provider === INCLUDED_VOICE) {
    return scope === "account" && status?.included === "available"
      ? ({ scope, useIncluded: true } as const)
      : undefined;
  }
  if (credential?.voiceId && activeVoiceProvider(status) !== provider) {
    return { scope, provider, voiceId: credential.voiceId };
  }
  return undefined;
}

/** Open Voice settings can be refreshed again before a previous read has settled. */
export function observeVoiceSettingsRead(
  read: Promise<void>,
  options: {
    isCurrent: () => boolean;
    isCancelled: (error: unknown) => boolean;
    bestEffort: (label: string, attempt: Promise<unknown>) => Promise<unknown>;
    onError: (error: unknown) => void;
    onSettled: () => void;
  },
): void {
  void read
    .catch((error: unknown) => {
      if (options.isCancelled(error)) return;
      if (options.isCurrent()) options.onError(error);
      else return options.bestEffort("read superseded voice settings", Promise.reject(error));
    })
    .finally(() => {
      if (options.isCurrent()) options.onSettled();
    });
}
