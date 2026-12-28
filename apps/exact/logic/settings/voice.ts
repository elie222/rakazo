import type { SettingsScope, VoiceCatalogEntry } from "@rakazo/contracts";
import {
  activeVoiceProvider,
  MAX_TRANSCRIPTION_VOCABULARY_LENGTH,
  savedVoiceTranscriptionVocabulary,
  voiceConnectionForm,
} from "@rakazo/contracts";
import type { Sources } from "../../app.contract.d.ts";
import { reply, rpc } from "../api/client.ts";
import { modelRef } from "../models/providers.ts";

const voiceScope = (spaceId: string): SettingsScope => (spaceId ? "space" : "account");

export const voiceSources: Pick<
  Sources,
  | "voiceSettings"
  | "voiceChoices"
  | "voiceSpeechModels"
  | "voiceTranscriptionVocabulary"
  | "connectVoice"
  | "disconnectVoice"
  | "useIncludedVoice"
  | "saveVoice"
  | "saveVoiceSpeechModel"
  | "saveVoiceCallModel"
> = {
  voiceSettings: async ([spaceId], store) => {
    const input = { scope: voiceScope(spaceId) };
    const options = { space: spaceId || undefined };
    if (
      spaceId &&
      !(await rpc(store, "spaceSettings/overrides", undefined, options)).includes("voice")
    ) {
      return {
        loaded: true,
        customized: false,
        ready: false,
        included: "",
        defaultProvider: "",
        providers: [],
      };
    }
    const [catalog, credentials, status] = await Promise.all([
      rpc(store, "voice/catalog", undefined, options),
      rpc(store, "voice/credentials", input, options),
      rpc(store, "voice/status", input, options),
    ]);
    const known = new Set(catalog.map((entry) => entry.id));
    const hidden = new Map(
      credentials
        .filter(({ provider }) => !known.has(provider))
        .map((credential) => [credential.provider, credential]),
    );
    const unavailable: VoiceCatalogEntry[] = [...hidden.values()].map((credential, index) => ({
      id: credential.provider,
      name:
        credential.providerName ??
        (hidden.size > 1 ? `Saved voice connection ${index + 1}` : "Saved voice connection"),
      description: "",
      transcribe: credential.transcribe,
    }));
    return {
      loaded: true,
      customized: true,
      ready: status.ready,
      included: status.included ?? "",
      defaultProvider: activeVoiceProvider(status),
      providers: [...catalog, ...unavailable].map((entry) => {
        const credential = credentials.find((item) => item.provider === entry.id);
        const { modelConnections, modelSignIn, serverEndpoint, minKeyLength } = voiceConnectionForm(
          {
            entry,
            credential,
            apiKey: "",
            baseUrl: "",
          },
        );
        return {
          id: entry.id,
          name: entry.name,
          available: known.has(entry.id),
          connected: Boolean(credential),
          hasKey: credential?.hasKey ?? false,
          keyless: entry.keyless ?? false,
          minKeyLength,
          freeformVoice: entry.freeformVoice ?? false,
          serverEndpoint,
          baseUrl: credential?.endpoint ?? "",
          sttBaseUrl: credential?.sttEndpoint ?? "",
          ttsModel: credential?.ttsModel ?? "",
          sttModel: credential?.sttModel ?? "",
          transcriptionVocabularyLimit: entry.transcriptionVocabulary
            ? MAX_TRANSCRIPTION_VOCABULARY_LENGTH
            : 0,
          transcriptionVocabulary: credential?.transcriptionVocabulary ?? "",
          voiceId: credential?.voiceId ?? "",
          realtime: entry.realtime === true,
          realtimeOnly: entry.realtimeOnly === true,
          modelConnectionOnly: entry.modelConnectionOnly === true,
          callModel: credential?.realtimeModel ?? entry.realtimeModels?.[0]?.id ?? "",
          callModels: (entry.realtimeModels ?? []).map(({ id, label }) => ({ key: id, label })),
          speechModel: credential?.speechModel ?? "",
          canSetSpeechModel: entry.speechModel === true,
          listsSpeechModels: entry.speechModels === true,
          modelSignIn: modelSignIn ?? "",
          modelSignInKey: modelSignIn ? modelRef(entry.id) : "",
          connections: modelConnections.map(({ id, label }) => ({ key: id, label })),
        };
      }),
    };
  },
  voiceChoices: async ([spaceId, provider, connected], store) => ({
    items: connected
      ? (
          await rpc(
            store,
            "voice/voices",
            { provider, scope: voiceScope(spaceId) },
            { space: spaceId || undefined },
          )
        ).map((voice) => ({
          key: voice.id,
          label: voice.label,
        }))
      : [],
  }),
  voiceSpeechModels: async ([spaceId, provider, listAvailable], store) => ({
    items: listAvailable
      ? (
          await rpc(
            store,
            "voice/models",
            { provider, scope: voiceScope(spaceId) },
            { space: spaceId || undefined },
          )
        ).map(({ id, label }) => ({ key: id, label }))
      : [],
  }),
  voiceTranscriptionVocabulary: ([provider, baseUrl, sttBaseUrl]) => ({
    value: savedVoiceTranscriptionVocabulary(
      {
        endpoint: provider.baseUrl,
        sttEndpoint: provider.sttBaseUrl,
        transcriptionVocabulary: provider.transcriptionVocabulary,
      },
      baseUrl,
      sttBaseUrl,
    ),
  }),
  connectVoice: (
    [
      spaceId,
      provider,
      apiKey,
      modelCredentialId,
      baseUrl,
      ttsModel,
      sttModel,
      voiceId,
      transcription,
    ],
    store,
  ) =>
    reply(async () => {
      await rpc(
        store,
        "voice/connect",
        {
          provider,
          apiKey,
          modelCredentialId: modelCredentialId || undefined,
          baseUrl: baseUrl || undefined,
          ttsModel: baseUrl ? ttsModel : undefined,
          sttModel: baseUrl ? sttModel : undefined,
          sttBaseUrl: baseUrl ? transcription.baseUrl : undefined,
          sttApiKey: baseUrl && transcription.baseUrl ? transcription.apiKey : undefined,
          transcriptionVocabulary:
            baseUrl && transcription.editVocabulary ? transcription.vocabulary : undefined,
          voiceId: voiceId || undefined,
          scope: voiceScope(spaceId),
        },
        { space: spaceId || undefined },
      );
    }),
  disconnectVoice: ([spaceId, provider], store) =>
    reply(async () => {
      await rpc(store, "voice/disconnect", { provider }, { space: spaceId || undefined });
    }),
  useIncludedVoice: (_args, store) =>
    reply(async () => {
      await rpc(store, "voice/setVoice", { scope: "account", useIncluded: true });
    }),
  saveVoice: ([spaceId, provider, voiceId], store) =>
    reply(async () => {
      await rpc(
        store,
        "voice/setVoice",
        { provider, voiceId, scope: voiceScope(spaceId) },
        { space: spaceId || undefined },
      );
    }),
  saveVoiceCallModel: ([spaceId, provider, realtimeModel], store) =>
    reply(async () => {
      await rpc(
        store,
        "voice/setRealtimeModel",
        { provider, realtimeModel, scope: voiceScope(spaceId) },
        { space: spaceId || undefined },
      );
    }),
  saveVoiceSpeechModel: ([spaceId, provider, speechModel], store) =>
    reply(async () => {
      await rpc(
        store,
        "voice/setSpeechModel",
        { provider, speechModel, scope: voiceScope(spaceId) },
        { space: spaceId || undefined },
      );
    }),
};
