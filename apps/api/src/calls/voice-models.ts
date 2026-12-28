import { ORPCError } from "@orpc/server";
import { VoiceAccountError } from "@rakazo/adapter-kit";
import {
  isSpeechModelId,
  resolveSpeechConnection,
  voiceCatalogEntry,
  voiceConnectionName,
  voiceProviderHasModelScopedVoices,
} from "@rakazo/adapters";
import type { Actor, SettingsScope, VoiceCredential } from "@rakazo/contracts";
import { ConnectionSetupError } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import {
  findModelCredential,
  findNewestUserVoiceCredential,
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
import {
  callModelPrefix,
  voiceCredentialDetails,
  voiceCredentialServer,
} from "./voice-model-connection.js";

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
  input: VoiceModelInput & {
    realtimeModel: string;
    callServer?: Pick<VoiceCredential, "endpoint" | "modelCredentialId">;
  },
): Promise<VoiceCredential> {
  const entry = voiceCatalogEntry(input.provider);
  if (!entry?.realtime && !entry?.optionalRealtime) {
    throw new ORPCError("BAD_REQUEST", { message: "This voice provider has no call model." });
  }
  const trimmed = input.realtimeModel.trim();
  if (trimmed ? !isSpeechModelId(trimmed) : !entry.optionalRealtime) {
    throw new ORPCError("BAD_REQUEST", { message: "That call model id is not valid." });
  }
  if (entry.optionalRealtime) {
    // Bind the choice to the saved server shown when the member enabled live audio.
    const cred = await findNewestUserVoiceCredential(deps.prisma, actor.userId, input.provider);
    const server = cred && (await voiceCredentialServer(deps, actor, cred));
    if (
      !server ||
      server.endpoint !== input.callServer?.endpoint ||
      server.modelCredentialId !== input.callServer.modelCredentialId
    ) {
      throw new ClientError("BAD_REQUEST", "The speech server changed. Reopen Voice settings.");
    }
    if (trimmed && server.modelCredentialId) {
      try {
        await resolveSpeechConnection(
          {
            prisma: deps.prisma,
            secretStore: deps.secrets,
            mcpAllowPrivateEndpoint: deps.env?.mcpAllowPrivateEndpoint,
          },
          actor,
          { credentialId: server.modelCredentialId, endpoint: server.endpoint },
        );
      } catch (error) {
        if (error instanceof ConnectionSetupError)
          throw new ClientError("BAD_REQUEST", error.message);
        throw error;
      }
    }
    return saveVoiceModel(
      deps,
      actor,
      input,
      { realtimeModel: trimmed ? callModelPrefix(cred.secretId) + trimmed : null },
      false,
      cred.secretId,
    );
  }
  const models = entry.realtimeModels ?? [];
  const index = models.findIndex((model) => model.id === trimmed);
  const modelProvider = index >= 0 ? models[index]?.modelProvider : undefined;
  if (modelProvider && !(await findModelCredential(deps.prisma, actor, modelProvider))) {
    throw new VoiceAccountError(
      undefined,
      `Connect ${voiceConnectionName(modelProvider)} in Models settings first.`,
    );
  }
  return saveVoiceModel(deps, actor, input, { realtimeModel: index === 0 ? null : trimmed }, true);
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
  expectedSecretId?: string,
): Promise<VoiceCredential> {
  // A model has its own voices, so one the new model lacks is replaced in the same save.
  // The voices only pick a replacement, so a listing that fails does not block saving the model.
  const modelVoices = listsVoices
    ? await bestEffort(
        "list the voices of a speech model",
        voicesOfModel(deps, actor, input, choice),
      )
    : undefined;
  const saved = await withTransactionRetry(() =>
    deps.prisma.$transaction(
      async (tx) => {
        const found = await tx.userVoiceCredential.findFirst({
          where: { userId: actor.userId, provider: input.provider },
          orderBy: newestVoiceCredentialOrder,
        });
        if (!found) {
          throw new ORPCError("BAD_REQUEST", { message: "Connect a voice provider first." });
        }
        if (expectedSecretId && found.secretId !== expectedSecretId) {
          throw new ClientError("BAD_REQUEST", "The speech server changed. Reopen Voice settings.");
        }
        await lockSpaceSettings(tx, actor);
        const target = await voicePreferenceTarget(tx, actor, input.scope);
        const preference = await findVoicePreference(tx, target, found.id);
        // Remember the model without taking the default. Another provider may already be
        // selected, and a new row still has no voice.
        if (!preference && Object.values(choice).every((model) => model === null)) {
          return { ...found, isDefault: false, voiceId: "", speechModel: "" };
        }
        const replacement =
          modelVoices?.length && !modelVoices.some((voice) => voice.id === preference?.voiceId)
            ? modelVoices[0]?.id
            : undefined;
        const saved = await saveVoicePreference(tx, target, found.id, {
          ...choice,
          ...(replacement ? { voiceId: replacement } : {}),
        });
        return {
          ...found,
          isDefault: saved.isDefault,
          voiceId: saved.voiceId,
          speechModel: saved.speechModel,
          realtimeModel: saved.realtimeModel,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
  // Clients replace the connection with this answer, so it says what the list says.
  const [details] = await voiceCredentialDetails(deps, actor, [saved]);
  return toVoiceCredential({ ...saved, ...details });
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
  options: { language?: string; standardOnly?: boolean; signal?: AbortSignal },
) {
  const { provider: id, speechModel, realtimeModel } = connection.cred;
  const provider = await voiceProviderFor(deps, id);
  return provider.listVoices(connection.apiKey, voiceContext(actor, options.signal), {
    ...(options.language ? { language: options.language } : {}),
    ...(options.standardOnly ? { standardOnly: true } : {}),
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
