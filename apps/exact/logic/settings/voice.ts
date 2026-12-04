import type { VoiceCatalogEntry } from "@rakazo/contracts";
import { voiceConnectionForm } from "@rakazo/contracts";
import type { Sources } from "../../app.contract.d.ts";
import { reply, rpc } from "../api/client.ts";
import { modelRef } from "../models/providers.ts";

export const voiceSources: Pick<
  Sources,
  "voiceSettings" | "voiceChoices" | "connectVoice" | "disconnectVoice" | "saveVoice"
> = {
  voiceSettings: async (_args, store) => {
    const [catalog, credentials, status] = await Promise.all([
      rpc(store, "voice/catalog", undefined),
      rpc(store, "voice/credentials", { scope: "account" }),
      rpc(store, "voice/status", { scope: "account" }),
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
      defaultProvider: status.provider ?? "",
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
          ttsModel: credential?.ttsModel ?? "",
          sttModel: credential?.sttModel ?? "",
          voiceId: credential?.voiceId ?? "",
          modelSignIn: modelSignIn ?? "",
          modelSignInKey: modelSignIn ? modelRef(entry.id) : "",
          connections: modelConnections.map(({ id, label }) => ({ key: id, label })),
        };
      }),
    };
  },
  voiceChoices: async ([provider, connected], store) => ({
    items: connected
      ? (await rpc(store, "voice/voices", { provider, scope: "account" })).map((voice) => ({
          key: voice.id,
          label: voice.label,
        }))
      : [],
  }),
  connectVoice: (
    [provider, apiKey, modelCredentialId, baseUrl, ttsModel, sttModel, voiceId],
    store,
  ) =>
    reply(async () => {
      await rpc(store, "voice/connect", {
        provider,
        apiKey,
        modelCredentialId: modelCredentialId || undefined,
        baseUrl: baseUrl || undefined,
        ttsModel: baseUrl ? ttsModel : undefined,
        sttModel: baseUrl ? sttModel : undefined,
        voiceId: voiceId || undefined,
        scope: "account",
      });
    }),
  disconnectVoice: ([provider], store) =>
    reply(async () => {
      await rpc(store, "voice/disconnect", { provider });
    }),
  saveVoice: ([provider, voiceId], store) =>
    reply(async () => {
      await rpc(store, "voice/setVoice", { provider, voiceId, scope: "account" });
    }),
};
