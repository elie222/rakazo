import { ORPCError } from "@orpc/server";
import type { AdapterContext, SecretStore } from "@rakazo/adapter-kit";
import { SecretStoreUnavailableError, VoiceAccountError } from "@rakazo/adapter-kit";
import {
  createVoiceProvider,
  isModelConnectionVoiceSecret,
  isSpeechModelId,
  isVoiceProviderId,
  MAX_SPEAK_CHARS,
  MAX_TRANSCRIBE_BYTES,
  modelConnectionVoiceSecret,
  NoVoiceConfigured,
  OPENAI_COMPATIBLE_VOICE_PROVIDER_ID,
  openAiCompatibleVoiceServer,
  resolveSpeechConnection,
  resolveVoiceKey,
  serializeOpenAiCompatibleVoiceSecret,
  VoiceProviderUnavailableError,
  voiceCallModelProvider,
  voiceCatalogEntry,
  voiceConnectionName,
} from "@rakazo/adapters";
import type { Actor, SettingsScope, VoiceCredential, VoiceStatus } from "@rakazo/contracts";
import {
  ConnectionSetupError,
  MIN_VOICE_API_KEY_LENGTH,
  SettingsScopeSchema,
} from "@rakazo/contracts";
import { ClientError, isTimeoutError, speakable, toUtterances } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  deleteUnreferencedCredentialSecret,
  findDefaultVoiceCredential,
  findVoiceCredential,
  findVoicePreference,
  fundableSpeechMicros,
  isDatabaseUnavailable,
  lockSpaceSettings,
  newestVoiceCredentialOrder,
  Prisma,
  runAsSystemInTransaction,
  runAsTenant,
  selectVoicePreference,
  voicePreferenceTarget,
  withTransactionRetry,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { markExpectedFailure } from "@rakazo/logging/hono";
import type { Context, Hono } from "hono";
import type { isTrustedOrigin } from "../auth/trusted-origins.js";
import { readBoundedBody } from "../http/http-body.js";
import { crossSiteCookieRequest } from "../http/rpc-route.js";
import type { DeploymentVoice } from "../voice/deployment-config.js";
import { deploymentVoiceStatus, MIN_DEPLOYMENT_LIVE_SECONDS } from "../voice/deployment-config.js";
import { hasDeploymentVoiceConsent } from "../voice/deployment-consent.js";
import {
  decodeAudioBase64,
  optionalString,
  parseVoiceRequestBody,
} from "../voice/http-audio-input.js";
import { throwIfVoiceRateLimited, voiceHttpError } from "../voice/http-errors.js";
import { TRANSCRIBE, withSpeechCost } from "../voice/operator-cost.js";
import { includedBotVoice, loadBotVoiceId } from "./bot-voice.js";
import type { SpeechSummarizer } from "./speech-summary.js";
import { voiceLinkOf } from "./voice-model-connection.js";

export interface VoiceDeps {
  prisma: PrismaClient;
  secrets: SecretStore;
  /** The instance flag (`MCP_ALLOW_PRIVATE_ENDPOINT`). */
  env?: { mcpAllowPrivateEndpoint?: boolean; deploymentVoice?: DeploymentVoice };
  /** Set only when `VOICE_SUMMARY_MIN_CHARS` turns spoken summaries on. */
  speechSummary?: { summarize: SpeechSummarizer; minChars: number };
}

/** A self-hosted speech server on a private address is limited like model endpoints. */
async function voiceMayUsePrivateEndpoint(deps: VoiceDeps, provider: string) {
  return (
    provider === OPENAI_COMPATIBLE_VOICE_PROVIDER_ID && deps.env?.mcpAllowPrivateEndpoint === true
  );
}

/** The voice adapter for a credential, with the caller's private-endpoint decision. */
export async function voiceProviderFor(deps: VoiceDeps, provider: string, realtimeModel?: string) {
  return createVoiceProvider(provider, {
    allowPrivateEndpoint: await voiceMayUsePrivateEndpoint(deps, provider),
    realtimeModel,
  });
}

const SPEECH_CONNECTION_REJECTED = "Check the speech server credentials in Models.";
const SPEAK_TIMEOUT_MS = 60_000;
export const MAX_SPEAK_REQUEST_BYTES = 16 * 1024;
export const MAX_TRANSCRIBE_REQUEST_BYTES = 4 * Math.ceil(MAX_TRANSCRIBE_BYTES / 3) + 1024;

export function voiceContext(
  actor: Pick<Actor, "userId" | "spaceId">,
  signal?: AbortSignal,
): AdapterContext {
  return {
    operationId: "voice",
    traceId: "voice",
    spaceId: actor.spaceId,
    userId: actor.userId,
    signal: signal ?? new AbortController().signal,
  };
}

export function toVoiceStatus(
  cred: {
    provider: string;
    voiceId: string;
    realtimeModel?: string | null;
    transcriptionEnabled?: boolean;
  } | null,
  included?: Awaited<ReturnType<typeof includedVoice>>,
): VoiceStatus {
  const active =
    cred ?? (included?.synthesize || included?.transcribe ? included.deployment : null);
  const entry = active ? voiceCatalogEntry(active.provider) : undefined;
  const status: VoiceStatus = {
    configured: Boolean(active),
    ready: Boolean(active?.voiceId),
    ...(entry?.realtimeOnly ? { synthesize: false } : {}),
    transcribe: Boolean(entry?.transcribe) && cred?.transcriptionEnabled !== false,
    realtime: Boolean(entry?.realtime),
    ...(entry?.realtimeOnly || (cred && voiceCallModelProvider(cred.provider, cred.realtimeModel))
      ? { realtimeOnly: true }
      : {}),
    provider: active?.provider ?? null,
    voiceId: active?.voiceId ?? "",
  };
  if (!cred && active) status.included = "active";
  else if (included?.synthesize) status.included = "available";
  return !cred && included ? deploymentVoiceStatus(status, included) : status;
}

export function toVoiceCredential(row: {
  id: string;
  provider: string;
  isDefault: boolean;
  voiceId: string;
  speechModel?: string | null;
  realtimeModel?: string | null;
  server?: ReturnType<typeof openAiCompatibleVoiceServer>;
  transcriptionEnabled?: boolean;
  /** False when the connection uses the account's model connection instead of a key. */
  hasKey?: boolean;
  modelCredentialId?: string;
}): VoiceCredential {
  const entry = voiceCatalogEntry(row.provider);
  const modelCredentialId = row.server?.modelCredentialId ?? row.modelCredentialId;
  return {
    id: row.id,
    provider: row.provider,
    ...(entry ? { providerName: entry.name } : {}),
    hasKey: modelCredentialId ? false : (row.hasKey ?? true),
    ...(modelCredentialId ? { modelCredentialId } : {}),
    isDefault: row.isDefault,
    voiceId: row.voiceId,
    speechModel: row.speechModel ?? "",
    ...(row.realtimeModel ? { realtimeModel: row.realtimeModel } : {}),
    transcribe: Boolean(entry?.transcribe) && row.transcriptionEnabled !== false,
    endpoint: row.server?.endpoint ?? "",
    sttEndpoint: row.server?.sttEndpoint ?? "",
    ttsModel: row.server?.ttsModel ?? "",
    sttModel: row.server?.sttModel ?? "",
    ...(row.server?.transcriptionVocabulary
      ? { transcriptionVocabulary: row.server.transcriptionVocabulary }
      : {}),
  };
}

async function readVoiceSecret(deps: VoiceDeps, actor: Pick<Actor, "userId">, secretId: string) {
  const secret = await deps.prisma.secret.findFirst({
    where: { id: secretId, userId: actor.userId, spaceId: null },
  });
  return secret ? deps.secrets.load(secret.ciphertext, secret.id) : null;
}

/**
 * A self-hosted connection's editable settings, read from its secret. Undefined for
 * hosted providers and for a secret that cannot be read, which still lists the connection.
 */
export async function voiceCredentialServer(
  deps: VoiceDeps,
  actor: Actor,
  row: { provider: string; secretId: string },
) {
  if (row.provider !== OPENAI_COMPATIBLE_VOICE_PROVIDER_ID) return undefined;
  try {
    const plaintext = await readVoiceSecret(deps, actor, row.secretId);
    return plaintext ? openAiCompatibleVoiceServer(plaintext) : undefined;
  } catch {
    // Reconnecting replaces an unreadable secret.
    return undefined;
  }
}

/**
 * Another server or speech model has its own voices, so saved voice choices cannot carry
 * over. Only self-hosted connections can change either while keeping the credential.
 */
export function voiceChoicesChanged(previousPlaintext: string | undefined, plaintext: string) {
  const previous = previousPlaintext ? openAiCompatibleVoiceServer(previousPlaintext) : undefined;
  if (!previous) return false;
  const next = openAiCompatibleVoiceServer(plaintext);
  return previous.endpoint !== next?.endpoint || previous.ttsModel !== next?.ttsModel;
}

/**
 * The secret to store. Hosted providers keep the bare key, or a marker to use the account's
 * model connection when the provider can and no key was given; a self-hosted server stores
 * its base URL, optional key, and model ids, validated like model connections.
 */
export function voiceCredentialPlaintext(input: {
  provider: string;
  plaintext: string;
  baseUrl?: string;
  sttBaseUrl?: string;
  sttApiKey?: string;
  ttsModel?: string;
  transcriptionEnabled?: boolean;
  sttModel?: string;
  transcriptionVocabulary?: string;
  /** The stored secret for this provider; blank fields keep its key and models. */
  previousPlaintext?: string;
  allowPrivateEndpoint?: boolean;
  /** With no key, the account's model connection to use; omitted uses the preferred one. */
  modelCredentialId?: string;
}): string {
  if (voiceCatalogEntry(input.provider)?.keyless) {
    // The credential row is what selects the provider; it has no key to keep.
    return input.provider;
  }
  if (input.provider !== OPENAI_COMPATIBLE_VOICE_PROVIDER_ID) {
    const entry = voiceCatalogEntry(input.provider);
    const key = input.plaintext.trim();
    if (entry?.modelConnectionOnly) {
      if (key) {
        throw new ORPCError("BAD_REQUEST", {
          message: "Connect this provider using Models settings.",
        });
      }
      return modelConnectionVoiceSecret(input.modelCredentialId);
    }
    if (!key && entry?.modelConnection) {
      return modelConnectionVoiceSecret(input.modelCredentialId);
    }
    if (key.length < MIN_VOICE_API_KEY_LENGTH) {
      throw new ORPCError("BAD_REQUEST", { message: "Enter an API key." });
    }
    return input.plaintext;
  }
  try {
    return serializeOpenAiCompatibleVoiceSecret(
      {
        baseUrl: input.baseUrl ?? "",
        sttBaseUrl: input.sttBaseUrl,
        apiKey: input.plaintext,
        sttApiKey: input.sttApiKey,
        ttsModel: input.ttsModel,
        transcriptionEnabled: input.transcriptionEnabled,
        sttModel: input.sttModel,
        transcriptionVocabulary: input.transcriptionVocabulary,
      },
      input.previousPlaintext,
      { allowPrivate: input.allowPrivateEndpoint },
    );
  } catch (error) {
    if (error instanceof ConnectionSetupError) throw new ClientError("BAD_REQUEST", error.message);
    throw error;
  }
}

/** Empty clears the speech model override. Anything else must be a header-safe model id. */
export function speechModelValue(speechModel: string): string | null {
  const trimmed = speechModel.trim();
  if (!trimmed) return null;
  if (!isSpeechModelId(trimmed)) {
    throw new ORPCError("BAD_REQUEST", { message: "That speech model id is not valid." });
  }
  return trimmed;
}

/** A configured service is available while the organization's credits can pay for it. */
export async function includedVoice(
  deps: VoiceDeps,
  actor: Pick<Actor, "userId" | "spaceId">,
  scope?: SettingsScope,
) {
  const deployment = deps.env?.deploymentVoice;
  if (!deployment) return undefined;
  const target = await voicePreferenceTarget(deps.prisma, actor, scope);
  if (target.scope !== "account") return undefined;
  const fundable = await fundableSpeechMicros(deps.prisma, actor);
  const affords = (micros: number) => fundable === null || fundable >= micros;
  const live = deployment.pricing.live;
  return {
    deployment,
    live: Boolean(
      live &&
        affords(Math.min(live.maxRequestMicros, live.microsPerUnit * MIN_DEPLOYMENT_LIVE_SECONDS)),
    ),
    synthesize: affords(deployment.pricing.synthesize.maxRequestMicros),
    transcribe:
      Boolean(voiceCatalogEntry(deployment.provider)?.transcribe) &&
      affords(deployment.pricing.transcribe.maxRequestMicros),
  };
}

/** Status must not decrypt a user's saved connection just to advertise capabilities. */
export async function effectiveVoiceStatus(deps: VoiceDeps, actor: Actor, scope?: SettingsScope) {
  const cred = await findDefaultVoiceCredential(deps.prisma, actor, scope);
  if (!cred) return toVoiceStatus(null, await includedVoice(deps, actor, scope));
  const allowance = scope === "account" ? includedVoice(deps, actor, scope) : undefined;
  return toVoiceStatus(cred, await bestEffort("check included voice allowance", allowance));
}

export async function loadDefaultVoiceCredential(
  deps: VoiceDeps,
  actor: Pick<Actor, "userId" | "spaceId">,
  scope?: SettingsScope,
  signal?: AbortSignal,
  operation: "synthesize" | "transcribe" = "synthesize",
) {
  return loadVoiceCredential(deps, actor, undefined, scope, signal, operation);
}

/** Keep refresh failures and linked-connection refusals safe for display. */
export async function withVoiceConnection<T>(
  provider: string,
  linked: boolean,
  run: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throwIfVoiceRateLimited(provider, error);
    const outage = voiceOutage(error);
    if (outage) {
      getLogger().warn("voice provider unavailable", {
        provider,
        reason: outage.cause instanceof Error ? outage.cause.name : "server error",
      });
      markExpectedFailure();
      throw outage;
    }
    // A request the caller cancelled says nothing about the connection.
    if (!linked || signal?.aborted) throw error;
    const name = voiceConnectionName(provider);
    if (error instanceof VoiceAccountError) {
      if (error.code === "VOICE_KEY_REJECTED") {
        throw new VoiceAccountError(
          error.code,
          provider === OPENAI_COMPATIBLE_VOICE_PROVIDER_ID
            ? SPEECH_CONNECTION_REJECTED
            : `${name} didn't accept the Models connection for voice. Disconnect and paste an API key.`,
        );
      }
      throw error;
    }
    getLogger().warn("voice could not use the model connection", {
      provider,
      reason: error instanceof Error ? error.name : "unknown",
    });
    throw new VoiceAccountError(
      undefined,
      `Couldn't use the ${name} connection from Models. Try again.`,
    );
  }
}

/** A provider outage or a request it left unanswered past its deadline, as one error to wait out. */
function voiceOutage(error: unknown): VoiceProviderUnavailableError | undefined {
  if (error instanceof VoiceProviderUnavailableError) return error;
  if (isTimeoutError(error)) return new VoiceProviderUnavailableError(undefined, { cause: error });
  return undefined;
}

/** The connection and the bearer its provider takes, read from a model connection if linked. */
export async function loadVoiceCredential(
  deps: VoiceDeps,
  actor: Pick<Actor, "userId" | "spaceId">,
  provider?: string,
  scope?: SettingsScope,
  signal?: AbortSignal,
  operation: "synthesize" | "transcribe" = "synthesize",
) {
  const cred = provider
    ? await findVoiceCredential(deps.prisma, actor, provider, scope)
    : await findDefaultVoiceCredential(deps.prisma, actor, scope);
  if (!cred) {
    // Named connections never fall back to operator funding.
    if (provider) return null;
    const included = await includedVoice(deps, actor, scope);
    const deployment = included?.[operation] ? included.deployment : undefined;
    if (!deployment) return null;
    const apiKey = voiceCredentialPlaintext({
      provider: deployment.provider,
      ...deployment.connection,
      allowPrivateEndpoint: deps.env?.mcpAllowPrivateEndpoint,
    });
    if (isModelConnectionVoiceSecret(apiKey))
      throw new Error("Deployment voice requires a server-owned connection");
    return {
      cred: {
        provider: deployment.provider,
        voiceId: deployment.voiceId,
        speechModel: deployment.pricing.synthesize.model,
        realtimeModel: "",
      },
      apiKey,
      linked: false,
      deployment: true,
    };
  }
  if (operation === "transcribe" && cred.transcriptionEnabled === false) return null;
  const plaintext = await readVoiceSecret(deps, actor, cred.secretId);
  if (plaintext === null) return null;
  const linked =
    cred.provider === OPENAI_COMPATIBLE_VOICE_PROVIDER_ID
      ? Boolean(openAiCompatibleVoiceServer(plaintext)?.modelCredentialId)
      : isModelConnectionVoiceSecret(plaintext) &&
        Boolean(voiceCatalogEntry(cred.provider)?.modelConnection);
  if (linked && cred.provider === OPENAI_COMPATIBLE_VOICE_PROVIDER_ID && operation === "transcribe")
    return null;
  const apiKey = await withVoiceConnection(
    cred.provider,
    linked,
    () =>
      resolveVoiceKey(
        {
          prisma: deps.prisma,
          secretStore: deps.secrets,
          mcpAllowPrivateEndpoint: deps.env?.mcpAllowPrivateEndpoint,
        },
        { userId: actor.userId, spaceId: actor.spaceId },
        cred.provider,
        plaintext,
        signal,
      ),
    signal,
  );
  return { cred, apiKey, linked, deployment: false };
}

export async function resolveVoiceTarget(
  deps: VoiceDeps,
  actor: Actor,
  input: { botId?: string; voiceId?: string; scope?: SettingsScope; signal?: AbortSignal },
) {
  const botVoiceId = input.botId ? await loadBotVoiceId(deps.prisma, actor, input.botId) : null;
  const loaded = await loadDefaultVoiceCredential(deps, actor, input.scope, input.signal);
  if (!loaded) throw new NoVoiceConfigured("key");
  const voiceId = input.voiceId || botVoiceId || loaded.cred.voiceId;
  if (!voiceId) throw new NoVoiceConfigured("voice");
  return { ...loaded, voiceId };
}

export async function persistVoiceCredential(
  deps: VoiceDeps,
  actor: Actor,
  input: {
    provider: string;
    plaintext: string;
    /** With no key, the account's model connection to use. */
    modelCredentialId?: string;
    voiceId?: string;
    speechModel?: string;
    baseUrl?: string;
    sttBaseUrl?: string;
    sttApiKey?: string;
    ttsModel?: string;
    transcriptionEnabled?: boolean;
    sttModel?: string;
    transcriptionVocabulary?: string;
    /** Which copy the connection becomes the default voice in; omitted is what applies. */
    scope?: SettingsScope;
    signal?: AbortSignal;
  },
): Promise<VoiceCredential> {
  if (!isVoiceProviderId(input.provider)) {
    throw new ORPCError("BAD_REQUEST", { message: "Unknown voice provider." });
  }
  // Read only the saved settings. Resolving a link here could copy a Models key into Voice.
  const previous =
    input.provider === OPENAI_COMPATIBLE_VOICE_PROVIDER_ID
      ? await findVoiceCredential(deps.prisma, actor, input.provider)
          .then((cred) => cred && readVoiceSecret(deps, actor, cred.secretId))
          .catch(() => undefined)
      : undefined;
  const allowPrivateEndpoint = await voiceMayUsePrivateEndpoint(deps, input.provider);
  const speechLink =
    input.provider === OPENAI_COMPATIBLE_VOICE_PROVIDER_ID ? input.modelCredentialId : undefined;
  const requestedSpeechModel =
    voiceCatalogEntry(input.provider)?.speechModel && input.speechModel !== undefined
      ? speechModelValue(input.speechModel)
      : undefined;
  const provider = createVoiceProvider(input.provider, { allowPrivateEndpoint });
  let plaintext: string;
  let apiKey: string;
  try {
    const models = {
      prisma: deps.prisma,
      secretStore: deps.secrets,
      mcpAllowPrivateEndpoint: allowPrivateEndpoint,
    };
    if (speechLink) {
      ({ plaintext, apiKey } = await resolveSpeechConnection(models, actor, {
        credentialId: speechLink,
        ttsModel: input.ttsModel,
      }));
    } else {
      plaintext = voiceCredentialPlaintext({
        ...input,
        previousPlaintext: previous ?? undefined,
        allowPrivateEndpoint,
      });
      apiKey = await resolveVoiceKey(models, actor, input.provider, plaintext, input.signal);
    }
  } catch (error) {
    if (error instanceof ClientError || error instanceof ORPCError) throw error;
    if (error instanceof ConnectionSetupError) throw new ClientError("BAD_REQUEST", error.message);
    if (error instanceof VoiceAccountError) throw new ClientError("BAD_REQUEST", error.message);
    // A cancelled request and a database outage are known by the error itself.
    if (input.signal?.aborted || isDatabaseUnavailable(error)) throw error;
    if (error instanceof SecretStoreUnavailableError) {
      throw new ClientError("SERVICE_UNAVAILABLE", "Service Unavailable", undefined, {
        cause: error,
      });
    }
    // Whatever else kept the linked connection from being used, the member's next step is the
    // same. The failure's text can quote the provider, so only its kind is logged.
    getLogger().warn("voice could not use the model connection", {
      provider: input.provider,
      reason: error instanceof Error ? error.name : "unknown",
    });
    throw new ClientError(
      "BAD_REQUEST",
      `Couldn't use the ${voiceCatalogEntry(input.provider)?.name ?? input.provider} connection from Models. Try again.`,
    );
  }
  const server =
    input.provider === OPENAI_COMPATIBLE_VOICE_PROVIDER_ID
      ? openAiCompatibleVoiceServer(plaintext)
      : undefined;
  const choicesChanged = voiceChoicesChanged(previous ?? undefined, plaintext);
  const verified = await provider.verify(apiKey, voiceContext(actor, input.signal));
  if (!verified.ok) {
    // No key was typed, so "check the key" would not help. Credit, rate limits and outages keep
    // the provider's own words.
    if (speechLink && verified.code === "VOICE_KEY_REJECTED")
      throw new ClientError("BAD_REQUEST", SPEECH_CONNECTION_REJECTED);
    const refusedLink =
      isModelConnectionVoiceSecret(plaintext) && verified.code === "VOICE_KEY_REJECTED";
    throw new ORPCError("BAD_REQUEST", {
      message: refusedLink
        ? `${voiceCatalogEntry(input.provider)?.name ?? input.provider} didn't accept the Models connection for voice. Paste an API key.`
        : (verified.message ?? "That key was rejected."),
    });
  }
  let voiceId = choicesChanged ? "" : (input.voiceId?.trim() ?? "");
  let validVoiceIds: string[] = [];
  if (!voiceId) {
    const voices = await withVoiceConnection(
      input.provider,
      Boolean(speechLink) || isModelConnectionVoiceSecret(plaintext),
      () =>
        provider.listVoices(apiKey, voiceContext(actor, input.signal), {
          model: requestedSpeechModel ?? undefined,
        }),
    );
    voiceId = voices[0]?.id ?? "";
    validVoiceIds = voices.map((voice) => voice.id);
  }
  const stored = await deps.secrets.put(plaintext, voiceContext(actor, input.signal));
  const transcriptionEnabled = speechLink
    ? false
    : voiceCatalogEntry(input.provider)?.optionalTranscription
      ? input.transcriptionEnabled
      : undefined;
  const cred = await withTransactionRetry(() =>
    deps.prisma.$transaction(
      async (tx) => {
        const existing = await tx.userVoiceCredential.findFirst({
          where: { userId: actor.userId, provider: input.provider },
          orderBy: newestVoiceCredentialOrder,
        });
        const secret = await tx.secret.create({
          data: {
            id: stored.id,
            userId: actor.userId,
            spaceId: null,
            kind: "voice",
            ciphertext: stored.ciphertext,
          },
        });
        const credential = !existing
          ? await tx.userVoiceCredential.create({
              data: {
                userId: actor.userId,
                provider: input.provider,
                secretId: secret.id,
                transcriptionEnabled,
              },
            })
          : await tx.userVoiceCredential.update({
              where: { id: existing.id },
              data: { secretId: secret.id, transcriptionEnabled },
            });
        await lockSpaceSettings(tx, actor);
        const target = await voicePreferenceTarget(tx, actor, input.scope);
        const previousPreference = existing
          ? await findVoicePreference(tx, target, existing.id)
          : null;
        const selectedVoiceId =
          voiceId || (choicesChanged ? "" : previousPreference?.voiceId) || "";
        const speechModel =
          requestedSpeechModel !== undefined
            ? requestedSpeechModel
            : previousPreference?.speechModel;
        await selectVoicePreference(tx, target, credential.id, selectedVoiceId, speechModel);
        if (existing && choicesChanged) {
          // The credential is account-wide but the account and each Space that overrides
          // voice keep their own voice. Move every other copy whose voice the new server
          // or model lacks onto the new default.
          const stale = {
            userId: actor.userId,
            credentialId: existing.id,
            voiceId: { notIn: validVoiceIds },
          };
          if (target.scope === "space") {
            await tx.userVoicePreference.updateMany({
              where: stale,
              data: { voiceId: selectedVoiceId },
            });
          }
          await runAsSystemInTransaction(
            tx,
            "move a voice connection's other Spaces onto its new server",
            () =>
              tx.spaceVoicePreference.updateMany({
                where: {
                  ...stale,
                  spaceMember: { settingOverrides: { some: { setting: "voice" } } },
                  ...(target.scope === "space" ? { spaceId: { not: actor.spaceId } } : {}),
                },
                data: { voiceId: selectedVoiceId },
              }),
          );
        }
        if (existing) {
          await deleteUnreferencedCredentialSecret(tx, {
            credentialKind: "voice",
            credentialId: existing.id,
            secretId: existing.secretId,
          });
        }
        return {
          ...credential,
          isDefault: true,
          voiceId: selectedVoiceId,
          speechModel: speechModel ?? "",
          realtimeModel: previousPreference?.realtimeModel,
          server,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
  return toVoiceCredential({ ...cred, ...voiceLinkOf(plaintext) });
}

export async function disconnectVoiceCredential(
  deps: VoiceDeps,
  actor: Actor,
  input: { provider: string },
): Promise<{ ok: true }> {
  const provider = input.provider.trim();
  if (!provider) {
    throw new ORPCError("BAD_REQUEST", { message: "Unknown voice provider." });
  }
  await withTransactionRetry(() =>
    deps.prisma.$transaction(
      async (tx) => {
        const existing = await tx.userVoiceCredential.findMany({
          where: { userId: actor.userId, provider },
        });
        if (existing.length === 0) return;
        const ids = existing.map((row) => row.id);
        const removed = { userId: actor.userId, credentialId: { in: ids } };
        await tx.userVoicePreference.deleteMany({ where: removed });
        await tx.spaceVoicePreference.deleteMany({ where: removed });
        await tx.userVoiceCredential.deleteMany({
          where: { userId: actor.userId, id: { in: ids } },
        });
        for (const row of existing) {
          await deleteUnreferencedCredentialSecret(tx, {
            credentialKind: "voice",
            credentialId: row.id,
            secretId: row.secretId,
          });
        }
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
  return { ok: true as const };
}

export async function prepareVoice(
  deps: VoiceDeps,
  actor: Actor,
  input: {
    text: string;
    voiceId?: string;
    botId?: string;
    scope?: SettingsScope;
    signal?: AbortSignal;
  },
) {
  try {
    const target = await resolveVoiceTarget(deps, actor, input);
    if (voiceCatalogEntry(target.cred.provider)?.realtimeOnly) {
      return { ready: false, utterances: [] as string[] };
    }
  } catch (error) {
    if (error instanceof NoVoiceConfigured) {
      return { ready: false, utterances: [] as string[] };
    }
    throw error;
  }
  return { ready: true, utterances: await spokenUtterances(deps, actor, input) };
}

async function spokenUtterances(
  deps: VoiceDeps,
  actor: Actor,
  input: { text: string; botId?: string; signal?: AbortSignal },
): Promise<string[]> {
  const full = toUtterances(input.text);
  const summary = deps.speechSummary;
  if (!input.botId || !summary) return full;
  if (speakable(input.text).length <= summary.minChars) return full;
  const spoken = await summary.summarize(actor, input.botId, input.text, input.signal);
  const utterances = spoken ? toUtterances(spoken) : [];
  return utterances.length > 0 ? utterances : full;
}

export async function synthesizeVoice(
  deps: VoiceDeps,
  actor: Actor,
  input: {
    text: string;
    voiceId?: string;
    botId?: string;
    scope?: SettingsScope;
    callId?: string;
    signal?: AbortSignal;
  },
) {
  input.signal?.throwIfAborted();
  const target = await resolveVoiceTarget(deps, actor, input);
  if (voiceCatalogEntry(target.cred.provider)?.realtimeOnly) {
    throw new ORPCError("BAD_REQUEST", {
      message: "This voice provider only supports live calls.",
    });
  }
  const text = input.text.trim();
  if (!text) throw new ORPCError("BAD_REQUEST", { message: "Nothing to speak." });
  if (text.length > MAX_SPEAK_CHARS) {
    throw new ORPCError("BAD_REQUEST", { message: "That utterance is too long to speak." });
  }
  const provider = await voiceProviderFor(deps, target.cred.provider);
  const deployment = target.deployment && deps.env?.deploymentVoice;
  const voiceId =
    deployment && !input.voiceId
      ? await includedBotVoice(
          target.voiceId,
          deployment,
          provider,
          target.apiKey,
          voiceContext(actor, input.signal),
          "speech",
        )
      : target.voiceId;
  const speech = { operation: "synthesize" as const, text, signal: input.signal };
  return withSpeechCost(deps, { ...actor, callId: input.callId }, target, speech, () =>
    withVoiceConnection(
      target.cred.provider,
      target.linked,
      () =>
        provider.synthesize(
          {
            text,
            voiceId,
            apiKey: target.apiKey,
            model: target.cred.speechModel || undefined,
            signal: input.signal,
          },
          voiceContext(actor, input.signal),
        ),
      input.signal,
    ),
  );
}

export async function transcribeVoice(
  deps: VoiceDeps,
  actor: Actor,
  input: {
    audio: Uint8Array;
    mimeType: string;
    language?: string;
    callId?: string;
    signal?: AbortSignal;
  },
) {
  input.signal?.throwIfAborted();
  const loaded = await loadDefaultVoiceCredential(
    deps,
    actor,
    undefined,
    input.signal,
    "transcribe",
  );
  if (!loaded) throw new NoVoiceConfigured("transcription");
  const provider = await voiceProviderFor(deps, loaded.cred.provider);
  if (!provider.transcribe) {
    throw new ORPCError("BAD_REQUEST", {
      message: "This provider cannot transcribe audio. Choose another provider in Voice settings.",
    });
  }
  if (input.audio.byteLength === 0 || input.audio.byteLength > MAX_TRANSCRIBE_BYTES) {
    throw new ORPCError("BAD_REQUEST", { message: "That recording is empty or too large." });
  }
  return withSpeechCost(deps, { ...actor, callId: input.callId }, loaded, TRANSCRIBE, () =>
    withVoiceConnection(
      loaded.cred.provider,
      loaded.linked,
      () =>
        provider.transcribe!(
          {
            audio: input.audio,
            model: loaded.deployment
              ? deps.env?.deploymentVoice?.pricing.transcribe.model
              : undefined,
            mimeType: input.mimeType || "audio/webm",
            language: input.language,
            apiKey: loaded.apiKey,
            signal: input.signal,
          },
          voiceContext(actor, input.signal),
        ),
      input.signal,
    ),
  );
}

/**
 * Transcribes inbound messaging audio (for example a Telegram voice note) with
 * the bot owner's default voice connection, as the app's dictation does. Null
 * when no provider can transcribe or the audio is too large; the caller treats
 * a throw the same way, so the file is delivered without a transcript.
 */
export async function transcribeInboundVoice(
  deps: VoiceDeps,
  owner: Pick<Actor, "userId" | "spaceId">,
  input: { audio: Uint8Array; mimeType: string; signal?: AbortSignal },
): Promise<string | null> {
  if (input.audio.byteLength > MAX_TRANSCRIBE_BYTES) return null;
  const loaded = await loadDefaultVoiceCredential(
    deps,
    owner,
    undefined,
    input.signal,
    "transcribe",
  );
  if (!loaded) return null;
  if (loaded.deployment) {
    const deployment = deps.env?.deploymentVoice;
    if (
      !deployment ||
      !(await hasDeploymentVoiceConsent(deps.prisma, owner, deployment, {
        synthesize: false,
        transcribe: true,
      }))
    )
      return null;
  }
  const provider = await voiceProviderFor(deps, loaded.cred.provider);
  if (!provider.transcribe) return null;
  const { text } = await withSpeechCost(deps, owner, loaded, TRANSCRIBE, () =>
    withVoiceConnection(
      loaded.cred.provider,
      loaded.linked,
      () =>
        provider.transcribe!(
          {
            audio: input.audio,
            model: loaded.deployment
              ? deps.env?.deploymentVoice?.pricing.transcribe.model
              : undefined,
            mimeType: input.mimeType,
            apiKey: loaded.apiKey,
            signal: input.signal,
          },
          voiceContext(owner, input.signal),
        ),
      input.signal,
    ),
  );
  return text;
}

export function mountVoiceHttpRoutes(
  app: Hono,
  deps: VoiceDeps,
  authenticate: (c: Context) => Promise<Actor | null>,
  env: Parameters<typeof isTrustedOrigin>[1],
) {
  app.use("/api/voice/*", async (c, next) => {
    if (crossSiteCookieRequest(c.req.raw, env)) {
      return c.json({ error: "Request origin is not allowed." }, 403);
    }
    return next();
  });

  app.post("/api/voice/speak", async (c) => {
    const actor = await authenticate(c);
    if (!actor) return c.json({ error: "Unauthorized" }, 401);
    const raw = await readBoundedBody(c.req.raw, MAX_SPEAK_REQUEST_BYTES);
    if (raw === null) return c.json({ error: "Request body is too large." }, 413);
    const body = parseVoiceRequestBody(raw);
    try {
      const clip = await runAsTenant(actor, () =>
        synthesizeVoice(deps, actor, {
          text: String((body as { text?: unknown }).text ?? ""),
          callId: optionalString(body.callId)?.slice(0, 200),
          voiceId: optionalString((body as { voiceId?: unknown }).voiceId),
          botId: optionalString((body as { botId?: unknown }).botId),
          scope: SettingsScopeSchema.safeParse((body as { scope?: unknown }).scope).data,
          signal: AbortSignal.any(
            [c.req.raw.signal, AbortSignal.timeout(SPEAK_TIMEOUT_MS)].filter(
              Boolean,
            ) as AbortSignal[],
          ),
        }),
      );
      // Copy into a fresh ArrayBuffer-backed view: DOM-lib BodyInit rejects
      // Uint8Array<ArrayBufferLike> since TS 5.7.
      return new Response(new Uint8Array(clip.bytes), {
        headers: {
          "content-type": clip.mimeType,
          "cache-control": "no-store",
          // Set only when the provider spoke with a voice other than the one asked for.
          ...(clip.voiceId ? { "x-voice-id": clip.voiceId } : {}),
        },
      });
    } catch (error) {
      return voiceHttpError(c, error);
    }
  });

  app.post("/api/voice/transcribe", async (c) => {
    const actor = await authenticate(c);
    if (!actor) return c.json({ error: "Unauthorized" }, 401);
    const raw = await readBoundedBody(c.req.raw, MAX_TRANSCRIBE_REQUEST_BYTES);
    if (raw === null) return c.json({ error: "Request body is too large." }, 413);
    const body = parseVoiceRequestBody(raw);
    const audioBase64 = String((body as { audioBase64?: unknown }).audioBase64 ?? "");
    const language = optionalString((body as { language?: unknown }).language);
    try {
      const audio = decodeAudioBase64(audioBase64);
      const result = await runAsTenant(actor, () =>
        transcribeVoice(deps, actor, {
          audio,
          mimeType: String((body as { mimeType?: unknown }).mimeType ?? "audio/webm"),
          language,
          callId: optionalString(body.callId)?.slice(0, 200),
          signal: c.req.raw.signal,
        }),
      );
      // A silent or unusable clip reaches the client as no words, with no error to report.
      if (!result.text.trim())
        getLogger().info("voice transcript empty", { bytes: audio.byteLength });
      return c.json({ text: result.text });
    } catch (error) {
      return voiceHttpError(c, error);
    }
  });
}
