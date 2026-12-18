import { ORPCError } from "@orpc/server";
import { VoiceAccountError } from "@rakazo/adapter-kit";
import {
  voiceCatalogEntry,
  voiceConnectionName,
  voiceProviderHasModelScopedVoices,
} from "@rakazo/adapters";
import type { Actor, SettingsScope, VoiceCredential } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import {
  findModelCredential,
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
  input: VoiceModelInput & { speechModel: string },
): Promise<VoiceCredential> {
  const entry = voiceCatalogEntry(input.provider);
  if (!entry?.speechModel) {
    throw new ORPCError("BAD_REQUEST", { message: "This voice provider has no speech model." });
  }
  return saveVoiceModel(
    deps,
    actor,
    input,
    { speechModel: speechModelValue(input.speechModel) },
    voiceProviderHasModelScopedVoices(input.provider),
  );
}

/** Saves the model of calls in the app. The catalog's first one is the default, kept as null. */
export async function updateVoiceRealtimeModel(
  deps: VoiceDeps,
  actor: Actor,
  input: VoiceModelInput & { realtimeModel: string },
): Promise<VoiceCredential> {
  const models = voiceCatalogEntry(input.provider)?.realtimeModels ?? [];
  const index = models.findIndex((model) => model.id === input.realtimeModel);
  if (index < 0) {
    throw new ORPCError("BAD_REQUEST", { message: "This voice provider has no such call model." });
  }
  const modelProvider = models[index]?.modelProvider;
  if (modelProvider && !(await findModelCredential(deps.prisma, actor, modelProvider))) {
    throw new VoiceAccountError(
      undefined,
      `Connect ${voiceConnectionName(modelProvider)} in Models settings first.`,
    );
  }
  const loaded = await loadVoiceCredential(deps, actor, input.provider, input.scope, input.signal);
  if (loaded?.realtimeOnly && modelProvider !== loaded.modelProvider) {
    throw new ClientError(
      "BAD_REQUEST",
      `Add an API key for ${voiceConnectionName(input.provider)} in Voice settings to use this call model.`,
    );
  }
  return saveVoiceModel(
    deps,
    actor,
    input,
    { realtimeModel: index === 0 ? null : input.realtimeModel },
    true,
  );
}

interface VoiceModelInput {
  provider: string;
  scope?: SettingsScope;
  signal?: AbortSignal;
}

async function saveVoiceModel(
  deps: VoiceDeps,
  actor: Actor,
  input: VoiceModelInput,
  choice: { speechModel: string | null } | { realtimeModel: string | null },
  listsVoices: boolean,
): Promise<VoiceCredential> {
  // A model has its own voices, so one the new model lacks is replaced in the same save.
  // The voices only pick a replacement, so a listing that fails does not block saving the model.
  const modelVoices = listsVoices
    ? await bestEffort(
        "list the voices of a speech model",
        voicesOfModel(deps, actor, input, choice),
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
        if (!preference && Object.values(choice).every((model) => model === null)) {
          return toVoiceCredential({ ...found, isDefault: false, voiceId: "", speechModel: "" });
        }
        const replacement =
          modelVoices?.length && !modelVoices.some((voice) => voice.id === preference?.voiceId)
            ? modelVoices[0]?.id
            : undefined;
        const saved = await saveVoicePreference(tx, target, found.id, {
          ...choice,
          ...(replacement ? { voiceId: replacement } : {}),
        });
        return toVoiceCredential({
          ...found,
          isDefault: saved.isDefault,
          voiceId: saved.voiceId,
          speechModel: saved.speechModel,
          realtimeModel: saved.realtimeModel,
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
}

async function voicesOfModel(
  deps: VoiceDeps,
  actor: Actor,
  input: VoiceModelInput,
  choice: { speechModel?: string | null; realtimeModel?: string | null },
) {
  const loaded = await loadVoiceCredential(deps, actor, input.provider, input.scope, input.signal);
  if (!loaded) return undefined;
  const connection = { ...loaded, cred: { ...loaded.cred, ...choice } };
  return withVoiceConnection(input.provider, loaded.linked, () =>
    listConnectionVoices(deps, actor, connection, { signal: input.signal }),
  );
}

/** The voices the connection's chosen models speak. */
export async function listConnectionVoices(
  deps: VoiceDeps,
  actor: Actor,
  connection: {
    apiKey: string;
    cred: { provider: string; speechModel?: string | null; realtimeModel?: string | null };
  },
  options: { language?: string; signal?: AbortSignal },
) {
  const { provider: id, speechModel, realtimeModel } = connection.cred;
  const provider = await voiceProviderFor(deps, id);
  return provider.listVoices(connection.apiKey, voiceContext(actor, options.signal), {
    ...(options.language ? { language: options.language } : {}),
    model: speechModel || undefined,
    realtimeModel: realtimeModel || undefined,
  });
}

export async function lookupConnectionVoice(
  deps: VoiceDeps,
  actor: Actor,
  input: VoiceModelInput & { voiceId: string },
) {
  const row = await loadVoiceCredential(deps, actor, input.provider, input.scope, input.signal);
  if (!row) {
    throw new ORPCError("BAD_REQUEST", { message: "Connect a voice provider first." });
  }
  const provider = await voiceProviderFor(deps, row.cred.provider);
  if (!provider.lookupVoice) {
    throw new ORPCError("BAD_REQUEST", {
      message: "This voice provider cannot look up voices by ID.",
    });
  }
  return withVoiceConnection(row.cred.provider, row.linked, () =>
    provider.lookupVoice!(
      row.apiKey,
      input.voiceId,
      voiceContext(actor, AbortSignal.timeout(15_000)),
    ),
  );
}
