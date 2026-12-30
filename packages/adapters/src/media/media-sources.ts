import type { MediaGenerationProvider, SecretStore } from "@rakazo/adapter-kit";
import type { MediaModelRole, ModelRoleSettings } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  JsonColumnMismatchError,
  mediaModelPrimaries,
  newestModelCredentialOrder,
  personalModelIn,
  readJsonColumn,
  reportJsonColumnOnce,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { z } from "zod";
import { aiRecipient } from "../models/ai-consent.js";
import { declinedAiRecipientKeys } from "../models/model-ai-recipient.js";
import { readModelCredential } from "../models/model-credential-read.js";
import {
  resolveStoredModelAuth,
  withModelCredentialLock,
} from "../models/model-credential-refresh.js";
import {
  modelProviderAllowed,
  modelProviderAllowlist,
} from "../models/model-provider-allowlist.js";
import type { ModelProviderDefinition } from "../models/model-provider-registry.js";
import { modelProviderDefinition, modelProviders } from "../models/model-provider-registry.js";
import { parseModelSecret } from "../models/model-secret.js";
import {
  MIN_OAUTH_VALIDITY_MS,
  oauthCredentialAccountId,
  resolveModelAuth,
} from "../runtime/pi/models/model-auth-resolution.js";
import { createOpenAiCompatibleFetch } from "../runtime/pi/models/pi-openai-compatible-provider.js";
import { credentialDigest } from "../secrets/credential-digest.js";
import type { MediaKind } from "./media-models.js";

/**
 * What made a generation, saved on its job: the run owner's own model connection, which costs
 * them nothing on Rakazo's side, or the deployment's hosted provider, which metering charges.
 */
export const mediaSourceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("connection"),
    connectionId: z.string().min(1),
    model: z.string().min(1),
    endpointDigest: z.string().optional(),
  }),
  z.object({ kind: z.literal("hosted") }),
]);
export type MediaSourceRecord = z.infer<typeof mediaSourceSchema>;

const HOSTED: MediaSourceRecord = { kind: "hosted" };

const mediaJobRequestSchema = z.object({ mediaSource: mediaSourceSchema });

/** Where a media job was made; undefined when its saved request is unreadable. */
export function readMediaJobSource(job: { id: string; request: unknown }) {
  try {
    return readJsonColumn(
      mediaJobRequestSchema,
      job.request,
      { table: "external_effects", column: "request", id: job.id },
      "reject",
    ).mediaSource;
  } catch (error) {
    if (!(error instanceof JsonColumnMismatchError)) throw error;
    reportJsonColumnOnce("Unreadable media job request", error.row);
    return undefined;
  }
}

export interface ResolvedMediaSource {
  record: MediaSourceRecord;
  provider: MediaGenerationProvider;
}

/** Where a run's media of one kind comes from, settled only when a tool first uses it. */
export type MediaSource = (signal?: AbortSignal) => Promise<ResolvedMediaSource | undefined>;

export interface RunMediaSources {
  image?: MediaSource;
  video?: MediaSource;
}

export interface MediaSourceDeps {
  prisma: Pick<
    PrismaClient,
    | "userModelCredential"
    | "secret"
    | "spaceSettingOverride"
    | "userModelRoleChoice"
    | "spaceModelRoleChoice"
  > &
    Partial<Pick<PrismaClient, "spaceMember" | "$transaction">>;
  secretStore: Pick<SecretStore, "load"> &
    Partial<Pick<SecretStore, "put" | "delete" | "isRemote">>;
  /** The deployment-wide provider, used when the owner has no connection that makes the media. */
  mediaGeneration?: MediaGenerationProvider;
  mcpAllowPrivateEndpoint?: boolean;
}

type MediaScope = { userId: string; spaceId: string };

/** Whether the member's Space is using an organization model instead of their personal main model. */
export async function hasOrganizationMainModel(
  prisma: Partial<Pick<PrismaClient, "spaceMember">>,
  scope: { userId: string; spaceId: string },
): Promise<boolean> {
  const membership = await prisma.spaceMember?.findUnique({
    where: { spaceId_userId: { spaceId: scope.spaceId, userId: scope.userId } },
    select: {
      organizationModelConnectionId: true,
      organizationModelProvider: true,
      organizationModelId: true,
    },
  });
  return Boolean(
    membership?.organizationModelConnectionId &&
      membership.organizationModelProvider &&
      membership.organizationModelId,
  );
}

/** Stored in a media role row when the member explicitly removed a dedicated media model. */
export const MEDIA_MODEL_DISABLED_PROVIDER = "none";

export function isDisabledMediaChoice(
  choice: { provider?: string; credentialId?: string; modelId: string } | null | undefined,
): boolean {
  return choice?.provider === MEDIA_MODEL_DISABLED_PROVIDER;
}

export function mainModelMediaChoice(
  role: MediaModelRole,
  connections: MediaConnection[],
  main: { provider?: string; credentialId?: string; modelId: string } | null | undefined,
): { connection: MediaConnection; model: string } | undefined {
  if (role !== "image" || !main?.modelId) return undefined;
  const kind = ROLE_KIND[role];
  const connection = main.credentialId
    ? connections.find((item) => item.id === main.credentialId)
    : connections.find((item) => item.provider === main.provider);
  if (!connection?.media[kind] || !connection.media.supportsMainModel?.(main.modelId)) {
    return undefined;
  }
  return { connection, model: main.modelId };
}

type ConnectionMedia = NonNullable<ModelProviderDefinition["media"]>;

export function connectionMedia(provider: string): ConnectionMedia | undefined {
  if (!modelProviderAllowed(modelProviderAllowlist(), provider)) return undefined;
  return modelProviderDefinition(provider)?.media;
}

export const ROLE_KIND = { image: "images", video: "video" } as const satisfies Record<
  MediaModelRole,
  MediaKind
>;

/** The owner's connections whose provider makes some media, newest first. */
export async function mediaConnections(
  prisma: Pick<PrismaClient, "userModelCredential">,
  scope: MediaScope,
) {
  const connections = await prisma.userModelCredential.findMany({
    where: {
      ...personalModelIn(scope),
      provider: { in: Object.keys(modelProviders).filter(connectionMedia) },
    },
    orderBy: newestModelCredentialOrder,
    select: { id: true, provider: true, label: true },
  });
  return connections.flatMap((connection) => {
    const media = connectionMedia(connection.provider);
    return media ? [{ ...connection, media }] : [];
  });
}
export type MediaConnection = Awaited<ReturnType<typeof mediaConnections>>[number];

// A policy change can hide the chosen server. Keep that choice from routing media elsewhere.
function isManualChoice(role: MediaModelRole, provider?: string) {
  return provider && modelProviderDefinition(provider)?.media?.[ROLE_KIND[role]] === "manual";
}

/**
 * The connection and model a kind of media runs on: the member's choice while its connection
 * remains and makes that media, else the main model when it makes that media, else the newest
 * connection that does, with its default. An explicit removal falls back only to the main model.
 */
export function mediaChoice(
  role: MediaModelRole,
  connections: MediaConnection[],
  chosen: { provider?: string; credentialId?: string; modelId: string } | null,
  main?: { provider?: string; credentialId?: string; modelId: string } | null,
): { connection: MediaConnection; model: string } | undefined {
  const kind = ROLE_KIND[role];
  if (isDisabledMediaChoice(chosen)) return mainModelMediaChoice(role, connections, main);
  const pinned = connections.find((item) => item.id === chosen?.credentialId);
  if (chosen && pinned?.media[kind]) return { connection: pinned, model: chosen.modelId };
  if (isManualChoice(role, chosen?.provider)) return undefined;
  const fromMain = mainModelMediaChoice(role, connections, main);
  if (fromMain) return fromMain;
  for (const connection of connections) {
    const list = connection.media[kind];
    if (list && list !== "manual") return { connection, model: list.defaultModel.id };
  }
  return undefined;
}

/** Builds the connection's media provider from its stored key or OAuth token; undefined once it is gone. */
async function connectionSource(
  deps: MediaSourceDeps,
  scope: MediaScope,
  connectionId: string,
  role: MediaModelRole,
  model: string,
  signal?: AbortSignal,
) {
  const connection = await deps.prisma.userModelCredential.findFirst({
    where: { id: connectionId, ...personalModelIn(scope) },
    select: { provider: true, secretId: true },
  });
  const media = connection && connectionMedia(connection.provider);
  if (!media) return undefined;
  const row = await deps.prisma.secret.findFirst({
    where: { id: connection.secretId, userId: scope.userId, spaceId: null },
  });
  if (!row) return undefined;
  const plaintext = await readModelCredential(deps.secretStore, row.ciphertext, row.id, "media");
  let secret: ReturnType<typeof parseModelSecret>;
  try {
    secret = parseModelSecret(plaintext);
  } catch {
    // A secret that decrypts but does not parse is as unusable as a removed connection.
    getLogger().warn("media.connection_secret_unreadable", { "media.connection_id": connectionId });
    return undefined;
  }
  const record: Extract<MediaSourceRecord, { kind: "connection" }> = {
    kind: "connection",
    connectionId,
    model,
  };
  const models = role === "image" ? { imageModel: model } : { videoModel: model };
  if (media.images === "manual") {
    if (secret.kind !== "openai_compatible") return undefined;
    // A server edit must not send an in-flight job ID to the new destination.
    if (role === "video") record.endpointDigest = credentialDigest(secret.baseUrl);
    const provider = media.create({
      ...models,
      apiKey: secret.apiKey ?? "",
      baseUrl: secret.baseUrl,
      gatewayFetch: createOpenAiCompatibleFetch(undefined, undefined, {
        headers: secret.headers,
        allowPrivate: deps.mcpAllowPrivateEndpoint,
      }),
    });
    return { record, provider };
  }
  if (secret.kind === "api_key") {
    const provider = media.create({
      apiKey: secret.key,
      zeroDataRetention: secret.zeroDataRetention,
      ...models,
    });
    return { record, provider };
  }
  if (secret.kind === "oauth" && !secret.reconnectRequired) {
    try {
      const canLockedRefresh = Boolean(
        scope.spaceId &&
          deps.secretStore.put &&
          deps.secretStore.delete &&
          deps.secretStore.isRemote &&
          deps.prisma.$transaction,
      );
      // Never spend a rotating refresh token without the shared credential lock and writer.
      if (!canLockedRefresh && secret.credential.expires - Date.now() < MIN_OAUTH_VALIDITY_MS) {
        return undefined;
      }
      const resolved = canLockedRefresh
        ? await withModelCredentialLock(connection.secretId, () =>
            resolveStoredModelAuth(
              deps.prisma as PrismaClient,
              deps.secretStore as Pick<SecretStore, "load" | "put" | "delete" | "isRemote">,
              { userId: scope.userId, spaceId: scope.spaceId! },
              { id: connectionId, secretId: connection.secretId },
              plaintext,
              connection.provider,
              { signal },
            ),
          )
        : await resolveModelAuth(plaintext, connection.provider, { signal });
      if (resolved.secret.kind !== "oauth") return undefined;
      const provider = media.create({
        apiKey: resolved.apiKey,
        accountId: oauthCredentialAccountId(resolved.secret.credential),
        ...models,
      });
      return { record, provider };
    } catch (error) {
      if (signal?.aborted) throw error;
      getLogger().warn("media.connection_oauth_unusable", {
        "media.connection_id": connectionId,
        error,
      });
      return undefined;
    }
  }
  return undefined;
}

/** The provider that made, or will keep checking, a video job saved with this source. */
export async function mediaVideoProviderForSource(
  deps: MediaSourceDeps,
  scope: MediaScope,
  source: MediaSourceRecord,
): Promise<MediaGenerationProvider | undefined> {
  if (source.kind === "hosted") return deps.mediaGeneration;
  const current = await connectionSource(deps, scope, source.connectionId, "video", source.model);
  return current?.record.endpointDigest === source.endpointDigest ? current?.provider : undefined;
}

/**
 * Where a run's images and videos come from: the model the owner chose for each, else the
 * main model when it makes that media, else the newest connection that makes it, else the
 * deployment's provider. An explicit removal never falls back to the deployment's provider.
 */
export async function resolveRunMediaSources(
  deps: MediaSourceDeps,
  scope: { userId: string; spaceId: string },
): Promise<RunMediaSources> {
  const connections = await mediaConnections(deps.prisma, scope);
  const hosted = deps.mediaGeneration;
  if (!connections.length && !hosted) return { image: undefined, video: undefined };
  const canReadRoles = Boolean(deps.prisma.spaceSettingOverride && deps.prisma.userModelRoleChoice);
  const [roles, orgMain] = await Promise.all([
    canReadRoles ? mediaModelPrimaries(deps.prisma, scope) : null,
    connections.length ? hasOrganizationMainModel(deps.prisma, scope) : Promise.resolve(false),
  ]);
  const main = connections.length && !orgMain ? (roles?.main ?? null) : null;
  const source = (
    role: MediaModelRole,
    chosen: ModelRoleSettings["primary"],
  ): MediaSource | undefined => {
    const kind = ROLE_KIND[role];
    const allowHosted = !isDisabledMediaChoice(chosen) && !isManualChoice(role, chosen?.provider);
    const fallback =
      allowHosted && hosted?.capabilities[kind] ? { record: HOSTED, provider: hosted } : undefined;
    const choice = mediaChoice(role, connections, chosen, main);
    if (!choice) return fallback && (() => Promise.resolve(fallback));
    const { connection, model } = choice;
    let own: Promise<ResolvedMediaSource | undefined> | undefined;
    return async (signal) => {
      // A failed or unusable key lookup is not kept, so a later call in the same turn tries again.
      own ??= connectionSource(deps, scope, connection.id, role, model, signal).catch(
        (error: unknown) => {
          own = undefined;
          throw error;
        },
      );
      const resolved = await own;
      if (!resolved) own = undefined;
      return resolved ?? fallback;
    };
  };
  return {
    image: source("image", roles?.image ?? null),
    video: source("video", roles?.video ?? null),
  };
}

/** The provider a member's pictures go to when their bots edit one, where it is their own connection. */
export async function imageConnectionProvider(
  prisma: MediaSourceDeps["prisma"],
  scope: { userId: string; spaceId: string },
): Promise<string | undefined> {
  const connections = await mediaConnections(prisma, scope);
  if (!connections.length) return undefined;
  const [orgMain, roles] = await Promise.all([
    hasOrganizationMainModel(prisma, scope),
    mediaModelPrimaries(prisma, scope),
  ]);
  return mediaChoice("image", connections, roles.image, orgMain ? null : roles.main)?.connection
    .provider;
}

/**
 * Whether this member declined the hosted service a media source sends their pictures to. Their
 * own connection is never declined: connecting it was their consent.
 */
export async function mediaRecipientDeclined(
  prisma: PrismaClient,
  scope: { userId: string; spaceId: string },
  source: MediaSourceRecord,
  hostedProvider: string,
): Promise<boolean> {
  if (source.kind === "connection") return false;
  const recipient = aiRecipient({ provider: hostedProvider, use: "model" });
  return recipient ? (await declinedAiRecipientKeys(prisma, scope)).has(recipient.key) : false;
}
