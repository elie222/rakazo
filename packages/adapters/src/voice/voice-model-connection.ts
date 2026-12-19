import type { SecretStore } from "@rakazo/adapter-kit";
import { VoiceAccountError } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { findModelCredential, findModelCredentialById } from "@rakazo/db";
import { readModelCredential } from "../models/model-credential-read.js";
import {
  resolveStoredModelAuth,
  withModelCredentialLock,
} from "../models/model-credential-refresh.js";
import {
  MODEL_PROVIDER_NOT_ALLOWED_ERROR,
  modelProviderAllowed,
  modelProviderAllowlist,
} from "../models/model-provider-allowlist.js";
import { listPiCatalog } from "../runtime/pi/models/pi-models.js";
import { isRetiredModelCredentialError } from "../runtime/pi/models/pi-oauth.js";
import type { SecretCleanupDeps } from "../secrets/secret-cleanup.js";
import { voiceCallModelForProvider, voiceCatalogEntry } from "./voice-factory.js";

/**
 * A voice connection's secret when it authenticates with one of the account's model connections
 * instead of a key of its own. It holds no token: each request reads the model connection, so a
 * refresh or reconnect there carries over. Without `credentialId`, as saved before a connection
 * could be chosen, it uses the provider's preferred connection. `provider` is set only when the
 * model connection belongs to a different provider than the voice provider (such as a ChatGPT
 * sign-in backing OpenAI live calls).
 */
export function modelConnectionVoiceSecret(credentialId?: string, provider?: string): string {
  return JSON.stringify({
    kind: "model_connection",
    ...(provider ? { provider } : {}),
    ...(credentialId ? { credentialId } : {}),
  });
}

/** The model connection a voice secret names, or undefined when the secret is a key. */
export function parseModelConnectionVoiceSecret(
  plaintext: string,
): { credentialId?: string; provider?: string } | undefined {
  // A pasted key is never parsed: only the exact shape written above counts.
  if (!plaintext.startsWith('{"kind":"model_connection"')) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || !("kind" in parsed)) return undefined;
  if (parsed.kind !== "model_connection") return undefined;
  const provider = "provider" in parsed ? parsed.provider : undefined;
  if (provider !== undefined && (typeof provider !== "string" || !provider)) {
    return undefined;
  }
  const credentialId = "credentialId" in parsed ? parsed.credentialId : undefined;
  if (credentialId !== undefined && (typeof credentialId !== "string" || !credentialId)) {
    return undefined;
  }
  // Anything but exactly what modelConnectionVoiceSecret writes, such as an extra field, is a key.
  if (plaintext !== modelConnectionVoiceSecret(credentialId, provider)) return undefined;
  return {
    ...(provider ? { provider } : {}),
    ...(credentialId ? { credentialId } : {}),
  };
}

export function isModelConnectionVoiceSecret(plaintext: string): boolean {
  return parseModelConnectionVoiceSecret(plaintext) !== undefined;
}

/**
 * When a voice secret links to a call-model provider (like ChatGPT for OpenAI), returns that
 * provider and its live call model; undefined for a key or same-provider model connection.
 */
export function voiceCallModelSecret(
  provider: string,
  plaintext: string,
): { modelProvider: string; realtimeModel: string; credentialId?: string } | undefined {
  const link = parseModelConnectionVoiceSecret(plaintext);
  if (!link?.provider) return undefined;
  const realtimeModel = voiceCallModelForProvider(provider, link.provider);
  if (!realtimeModel) return undefined;
  return {
    modelProvider: link.provider,
    realtimeModel,
    ...(link.credentialId ? { credentialId: link.credentialId } : {}),
  };
}

export type VoiceKeyDeps = {
  prisma: Pick<PrismaClient, "$transaction" | "userModelCredential" | "userModelPreference"> &
    SecretCleanupDeps["prisma"];
  secretStore: Pick<SecretStore, "load" | "put" | "delete" | "isRemote">;
};

/**
 * The bearer a voice adapter sends: the stored key, or a current one from the account's model
 * connection to the provider, refreshed and retired under the same lock a model run uses.
 */
export async function resolveVoiceKey(
  deps: VoiceKeyDeps,
  scope: { userId: string; spaceId: string },
  provider: string,
  plaintext: string,
  signal?: AbortSignal,
): Promise<string> {
  const callModel = voiceCallModelSecret(provider, plaintext);
  if (callModel) {
    const { apiKey } = await resolveModelConnectionKey(deps, scope, callModel.modelProvider, {
      credentialId: callModel.credentialId,
      signal,
    });
    return apiKey;
  }
  // Only a provider the catalog lets use the model connection may; elsewhere it is a pasted key.
  const link = parseModelConnectionVoiceSecret(plaintext);
  if (!link || link.provider || !voiceCatalogEntry(provider)?.modelConnection) return plaintext;
  const { apiKey } = await resolveModelConnectionKey(deps, scope, provider, {
    credentialId: link.credentialId,
    signal,
  });
  return apiKey;
}

/** The name of a connection voice uses, as Voice or Models settings shows it. */
export function voiceConnectionName(provider: string): string {
  return (
    voiceCatalogEntry(provider)?.name ??
    listPiCatalog().find((entry) => entry.provider === provider)?.providerName ??
    provider
  );
}

/** A current bearer from the account's model connection, the preferred one unless one is named. */
export async function resolveModelConnectionKey(
  deps: VoiceKeyDeps,
  scope: { userId: string; spaceId: string },
  provider: string,
  { credentialId, signal }: { credentialId?: string; signal?: AbortSignal } = {},
): Promise<{ apiKey: string; credentialId: string }> {
  // A model connection the deployment's allowlist refuses is not borrowed for voice either.
  if (!modelProviderAllowed(modelProviderAllowlist(), provider)) {
    throw new VoiceAccountError(undefined, MODEL_PROVIDER_NOT_ALLOWED_ERROR);
  }
  const missing = () =>
    new VoiceAccountError(
      undefined,
      `Connect ${voiceConnectionName(provider)} in Models settings.`,
    );
  const credential = credentialId
    ? await findModelCredentialById(deps.prisma, scope, credentialId, provider)
    : await findModelCredential(deps.prisma, scope, provider);
  if (!credential) throw missing();
  return withModelCredentialLock(credential.secretId, async () => {
    const row = await deps.prisma.secret.findFirst({
      where: { id: credential.secretId, userId: scope.userId, spaceId: null },
    });
    if (!row) throw missing();
    const stored = await readModelCredential(deps.secretStore, row.ciphertext, row.id, "voice");
    try {
      const { secret, apiKey } = await resolveStoredModelAuth(
        deps.prisma,
        deps.secretStore,
        scope,
        credential,
        stored,
        provider,
        { signal },
      );
      if (!apiKey) throw missing();
      // Audio requests carry no retention routing, so a protected connection is never borrowed.
      if (secret.kind === "api_key" && secret.zeroDataRetention) {
        throw new VoiceAccountError(
          undefined,
          "This model connection keeps zero data retention, which voice can't enforce. Add a separate key.",
        );
      }
      return { apiKey, credentialId: credential.id };
    } catch (error) {
      if (isRetiredModelCredentialError(error)) throw missing();
      throw error;
    }
  });
}
