import type { SecretStore } from "@rakazo/adapter-kit";
import { VoiceAccountError } from "@rakazo/adapter-kit";
import { normalizeOpenAiCompatibleBaseUrl, OPENAI_COMPATIBLE_PROVIDER_ID } from "@rakazo/contracts";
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
import { parseModelSecret } from "../models/model-secret.js";
import {
  openAiCompatibleVoiceServer,
  parseOpenAiCompatibleVoiceSecret,
  serializeOpenAiCompatibleVoiceSecret,
} from "../providers/voice/openai-compatible/openai-compatible-voice.js";
import { listPiCatalog } from "../runtime/pi/models/pi-models.js";
import { isRetiredModelCredentialError } from "../runtime/pi/models/pi-oauth.js";
import type { SecretCleanupDeps } from "../secrets/secret-cleanup.js";
import { voiceCatalogEntry } from "./voice-factory.js";

/**
 * A voice connection's secret when it authenticates with one of the account's model connections
 * to the same provider instead of a key of its own. It holds no token: each request reads the
 * model connection, so a refresh or reconnect there carries over. Without `credentialId`, as
 * saved before a connection could be chosen, it uses the provider's preferred connection.
 */
export function modelConnectionVoiceSecret(credentialId?: string): string {
  return JSON.stringify(
    credentialId ? { kind: "model_connection", credentialId } : { kind: "model_connection" },
  );
}

/** The model connection a voice secret names, or undefined when the secret is a key. */
export function parseModelConnectionVoiceSecret(
  plaintext: string,
): { credentialId?: string } | undefined {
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
  const credentialId = "credentialId" in parsed ? parsed.credentialId : undefined;
  if (credentialId !== undefined && (typeof credentialId !== "string" || !credentialId)) {
    return undefined;
  }
  // Anything but exactly what modelConnectionVoiceSecret writes, such as an extra field, is a key.
  if (plaintext !== modelConnectionVoiceSecret(credentialId)) return undefined;
  return credentialId ? { credentialId } : {};
}

export function isModelConnectionVoiceSecret(plaintext: string): boolean {
  return parseModelConnectionVoiceSecret(plaintext) !== undefined;
}

export type VoiceKeyDeps = {
  prisma: Pick<PrismaClient, "$transaction" | "userModelCredential" | "userModelPreference"> &
    SecretCleanupDeps["prisma"];
  secretStore: Pick<SecretStore, "load" | "put" | "delete" | "isRemote">;
  mcpAllowPrivateEndpoint?: boolean;
};

/** Pin the chosen server, but borrow its current credentials only for the outbound request. */
export async function resolveSpeechConnection(
  deps: VoiceKeyDeps,
  scope: { userId: string; spaceId: string },
  {
    credentialId,
    endpoint,
    ttsModel,
  }: { credentialId: string; endpoint?: string; ttsModel?: string },
) {
  const provider = OPENAI_COMPATIBLE_PROVIDER_ID;
  if (!modelProviderAllowed(modelProviderAllowlist(), provider))
    throw new VoiceAccountError(undefined, MODEL_PROVIDER_NOT_ALLOWED_ERROR);
  const credential = await findModelCredentialById(deps.prisma, scope, credentialId, provider);
  const row =
    credential &&
    (await deps.prisma.secret.findFirst({
      where: { id: credential.secretId, userId: scope.userId, spaceId: null },
    }));
  const model =
    row &&
    parseModelSecret(await readModelCredential(deps.secretStore, row.ciphertext, row.id, "voice"));
  if (
    model?.kind !== "openai_compatible" ||
    (endpoint !== undefined && normalizeOpenAiCompatibleBaseUrl(model.baseUrl) !== endpoint)
  )
    throw new VoiceAccountError(undefined, "Choose the speech server again in Voice settings.");
  const apiKey = serializeOpenAiCompatibleVoiceSecret(
    { baseUrl: model.baseUrl, apiKey: model.apiKey, headers: model.headers, ttsModel },
    undefined,
    { allowPrivate: deps.mcpAllowPrivateEndpoint },
  );
  const speech = parseOpenAiCompatibleVoiceSecret(apiKey);
  const plaintext = JSON.stringify({
    kind: "model_speech",
    credentialId,
    endpoint: speech.baseUrl,
    ttsModel: speech.ttsModel,
  });
  return { plaintext, apiKey };
}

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
  if (provider === OPENAI_COMPATIBLE_PROVIDER_ID) {
    const server = openAiCompatibleVoiceServer(plaintext);
    if (!server?.modelCredentialId) return plaintext;
    return (
      await resolveSpeechConnection(deps, scope, {
        credentialId: server.modelCredentialId,
        endpoint: server.endpoint,
        ttsModel: server.ttsModel,
      })
    ).apiKey;
  }
  // Only a provider the catalog lets use the model connection may; elsewhere it is a pasted key.
  const link = parseModelConnectionVoiceSecret(plaintext);
  if (!link || !voiceCatalogEntry(provider)?.modelConnection) return plaintext;
  const { apiKey } = await resolveModelConnectionKey(deps, scope, provider, {
    credentialId: link.credentialId,
    signal,
  });
  return apiKey;
}

/** The name of a connection voice uses, as Voice or Models settings shows it. */
export function voiceConnectionName(provider: string): string {
  const voice = voiceCatalogEntry(provider);
  const piName = listPiCatalog().find((entry) => entry.provider === provider)?.providerName;
  if (voice?.modelConnectionOnly) return piName ?? voice.name;
  return voice?.name ?? piName ?? provider;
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
    const stored = await readModelCredential(
      deps.secretStore,
      row.ciphertext,
      row.id,
      "voice",
      signal,
    );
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
