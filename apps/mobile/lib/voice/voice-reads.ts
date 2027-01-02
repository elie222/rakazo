import type { VoiceCatalogEntry } from "@rakazo/contracts";
import { selectVoiceProvider, voiceListInput } from "@rakazo/contracts";
import { queryClient, rpcQuery } from "../query/query";
import type { SettingsTarget } from "../query/settings-target";

/** A Space's override is read from that Space even when another one is selected. */
const targetSpace = (target: SettingsTarget) =>
  target.scope === "space" ? target.spaceId : undefined;
export const voiceReads = (target: SettingsTarget) => {
  const input = { scope: target.scope };
  const spaceId = targetSpace(target);
  return {
    catalog: rpcQuery("voice/catalog", undefined, spaceId),
    credentials: rpcQuery("voice/credentials", input, spaceId),
    status: rpcQuery("voice/status", input, spaceId),
  };
};
export const voicesRead = (
  target: SettingsTarget,
  catalog: VoiceCatalogEntry[],
  provider: string,
  standardOnly = true,
) =>
  rpcQuery(
    "voice/voices",
    voiceListInput(catalog, provider, target.scope, standardOnly),
    targetSpace(target),
  );
export const modelsRead = (target: SettingsTarget, provider: string) =>
  rpcQuery("voice/models", { provider, scope: target.scope }, targetSpace(target));
export const voiceLookupRead = (target: SettingsTarget, provider: string, voiceId: string) =>
  rpcQuery("voice/lookupVoice", { provider, voiceId, scope: target.scope }, targetSpace(target));

/** What this screen showed last in this space, so a revisit paints it before refreshing. */
export function cachedVoiceSettings(target: SettingsTarget) {
  const reads = voiceReads(target);
  const catalog = queryClient.getQueryData(reads.catalog.queryKey);
  const credentials = queryClient.getQueryData(reads.credentials.queryKey);
  const status = queryClient.getQueryData(reads.status.queryKey);
  if (!catalog || !credentials || !status) return null;
  const provider = selectVoiceProvider(catalog, status, credentials);
  const credential = credentials.find((entry) => entry.provider === provider);
  const voices = credential
    ? queryClient.getQueryData(voicesRead(target, catalog, provider).queryKey)
    : [];
  return { catalog, credentials, status, provider, credential, voices: voices ?? [] };
}
