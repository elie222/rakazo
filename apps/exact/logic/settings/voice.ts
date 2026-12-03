import { MIN_VOICE_API_KEY_LENGTH, voiceConnectionForm } from "@rakazo/contracts";
import type { Sources } from "../../app.contract.d.ts";
import { reply, rpc } from "../api/client.ts";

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
    return {
      loaded: true,
      defaultProvider: status.provider ?? "",
      providers: catalog.map((entry) => {
        const credential = credentials.find((item) => item.provider === entry.id);
        const serverEndpoint = entry.serverEndpoint ?? Boolean(credential?.endpoint);
        const { modelConnections } = voiceConnectionForm({
          entry,
          credential,
          apiKey: "",
          baseUrl: "",
        });
        return {
          id: entry.id,
          name: entry.name,
          connected: Boolean(credential),
          hasKey: credential?.hasKey ?? false,
          keyless: entry.keyless ?? false,
          minKeyLength: entry.keyless || serverEndpoint ? 0 : MIN_VOICE_API_KEY_LENGTH,
          freeformVoice: entry.freeformVoice ?? false,
          serverEndpoint,
          baseUrl: credential?.endpoint ?? "",
          ttsModel: credential?.ttsModel ?? "",
          sttModel: credential?.sttModel ?? "",
          voiceId: credential?.voiceId ?? "",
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
