import { ORPCError } from "@orpc/server";
import { voiceCatalogEntry } from "@rakazo/adapters";
import type { Actor, SettingsScope, VoiceCredential } from "@rakazo/contracts";
import {
  findVoicePreference,
  lockSpaceSettings,
  newestVoiceCredentialOrder,
  Prisma,
  saveVoicePreference,
  voicePreferenceTarget,
  withTransactionRetry,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { VoiceDeps } from "./voice.js";
import {
  loadVoiceCredential,
  speechModelValue,
  toVoiceCredential,
  voiceContext,
  voiceProviderFor,
  withVoiceConnection,
} from "./voice.js";

export async function updateVoiceSpeechModel(
  deps: VoiceDeps,
  actor: Actor,
  input: { provider: string; scope?: SettingsScope; signal?: AbortSignal } & (
    | { speechModel: string }
    | { callModel: string }
  ),
): Promise<VoiceCredential> {
  const entry = voiceCatalogEntry(input.provider);
  const call = "callModel" in input;
  if (call && !entry?.callModels?.some((model) => model.id === input.callModel)) {
    throw new ORPCError("BAD_REQUEST", { message: "Choose a supported call model." });
  }
  if (!call && !entry?.speechModel) {
    throw new ORPCError("BAD_REQUEST", { message: "This voice provider has no speech model." });
  }
  const speechModel = call ? null : speechModelValue(input.speechModel);
  // A model has its own voices, so one the new model lacks is replaced in the same save.
  // The voices only pick a replacement, so a listing that fails does not block saving the model.
  const modelVoices =
    !call && entry?.speechModels
      ? await bestEffort(
          "list the voices of a speech model",
          voicesOfSpeechModel(deps, actor, input, speechModel),
        )
      : undefined;
  return withTransactionRetry(() =>
    deps.prisma.$transaction(
      async (tx) => {
        const found = await tx.userVoiceCredential.findFirst({
          where: { userId: actor.userId, provider: input.provider },
          orderBy: newestVoiceCredentialOrder,
        });
        if (!found) {
          throw new ORPCError("BAD_REQUEST", { message: "Connect a voice provider first." });
        }
        await lockSpaceSettings(tx, actor);
        const target = await voicePreferenceTarget(tx, actor, input.scope);
        const preference = await findVoicePreference(tx, target, found.id);
        // Remember the model without taking the default. Another provider may already be
        // selected, and a new row still has no voice.
        if (!call && !preference && speechModel === null) {
          return toVoiceCredential({ ...found, isDefault: false, voiceId: "", speechModel: "" });
        }
        const replacement =
          modelVoices?.length && !modelVoices.some((voice) => voice.id === preference?.voiceId)
            ? modelVoices[0]?.id
            : undefined;
        const saved = await saveVoicePreference(tx, target, found.id, {
          ...(call ? { callModel: input.callModel } : { speechModel }),
          ...(replacement ? { voiceId: replacement } : {}),
        });
        return toVoiceCredential({
          ...found,
          isDefault: saved.isDefault,
          voiceId: saved.voiceId,
          speechModel: saved.speechModel,
          callModel: saved.callModel,
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
}

async function voicesOfSpeechModel(
  deps: VoiceDeps,
  actor: Actor,
  input: { provider: string; scope?: SettingsScope; signal?: AbortSignal },
  speechModel: string | null,
) {
  const loaded = await loadVoiceCredential(deps, actor, input.provider, input.scope, input.signal);
  if (!loaded) return undefined;
  const provider = await voiceProviderFor(deps, input.provider);
  return withVoiceConnection(input.provider, loaded.linked, () =>
    provider.listVoices(loaded.apiKey, voiceContext(actor, input.signal), {
      model: speechModel ?? undefined,
    }),
  );
}
