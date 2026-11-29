import type { MediaGenerationProvider, SecretStore } from "@rakazo/adapter-kit";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type { MediaModelRole, ModelRoleSettings } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  appliedModelRole,
  JsonColumnMismatchError,
  newestModelCredentialOrder,
  readJsonColumn,
  reportJsonColumnOnce,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { z } from "zod";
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
import { isRetiredModelCredentialError } from "../runtime/pi/models/pi-oauth.js";
import type { SecretCleanupDeps } from "../secrets/secret-cleanup.js";
import type { MediaKind } from "./media-models.js";

/**
 * What made a generation, saved on its job: the run owner's own model connection, which costs
 * them nothing on Rakazo's side, or the deployment's hosted provider, which metering charges.
 */
export const mediaSourceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("connection"),
    connectionId: z.string().min(1),
    // compat-shim(after v0.15.0): jobs the previous release saves name no model; it made the default.
    model: z.string().min(1).optional(),
  }),
  z.object({ kind: z.literal("hosted") }),
]);
export type MediaSourceRecord = z.infer<typeof mediaSourceSchema>;

const HOSTED: MediaSourceRecord = { kind: "hosted" };

const mediaJobRequestSchema = z.object({
  // compat-shim(after v0.15.0): jobs the previous release saves carry no source; all were hosted.
  mediaSource: mediaSourceSchema.optional().transform((source) => source ?? HOSTED),
});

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
export type MediaSource = () => Promise<ResolvedMediaSource | undefined>;

export interface RunMediaSources {
  image?: MediaSource;
  video?: MediaSource;
}

type MediaOAuthPrisma = Pick<PrismaClient, "$transaction" | "secret"> & SecretCleanupDeps["prisma"];
type MediaOAuthSecretStore = Pick<SecretStore, "load" | "put" | "delete" | "isRemote">;

export interface MediaSourceDeps {
  prisma: Pick<
    PrismaClient,
    | "userModelCredential"
    | "secret"
    | "spaceSettingOverride"
    | "userModelRoleChoice"
    | "spaceModelRoleChoice"
  > &
    Partial<MediaOAuthPrisma>;
  secretStore: Pick<SecretStore, "load"> & Partial<MediaOAuthSecretStore>;
  /** The deployment-wide provider, used when the owner has no connection that makes the media. */
  mediaGeneration?: MediaGenerationProvider;
}

function canRefreshOAuth(
  deps: MediaSourceDeps,
): deps is MediaSourceDeps & { prisma: MediaOAuthPrisma; secretStore: MediaOAuthSecretStore } {
  return (
    typeof deps.prisma.$transaction === "function" &&
    typeof deps.secretStore.put === "function" &&
    typeof deps.secretStore.delete === "function" &&
    typeof deps.secretStore.isRemote === "function"
  );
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
  userId: string,
) {
  const connections = await prisma.userModelCredential.findMany({
    where: { userId, provider: { in: Object.keys(modelProviders).filter(connectionMedia) } },
    orderBy: newestModelCredentialOrder,
    select: { id: true, provider: true, label: true },
  });
  return connections.flatMap((connection) => {
    const media = connectionMedia(connection.provider);
    return media ? [{ ...connection, media }] : [];
  });
}
export type MediaConnection = Awaited<ReturnType<typeof mediaConnections>>[number];

type MediaSavedChoice = { credentialId?: string; modelId: string };
type MediaRoleSelection =
  | MediaSavedChoice
  | { primary: MediaSavedChoice | null; backups?: readonly MediaSavedChoice[] }
  | null;

/**
 * Ordered connections and models a kind of media tries:
 * - When a primary model is explicitly chosen: primary, then fallbacks in order, then the run's
 *   own provider, then the newest remaining connections.
 * - When primary is unset (Same as bot's model): the run's own model connection/provider first
 *   when it makes that media, then fallbacks in order, then the newest remaining connections.
 */
export function mediaChoices(
  role: MediaModelRole,
  connections: MediaConnection[],
  chosen: MediaRoleSelection,
  preferred?: { credentialId?: string; provider?: string },
): Array<{ connection: MediaConnection; model: string }> {
  const kind = ROLE_KIND[role];
  const primary = chosen && "primary" in chosen ? chosen.primary : chosen;
  const backups = chosen && "primary" in chosen ? (chosen.backups ?? []) : [];
  const results: Array<{ connection: MediaConnection; model: string }> = [];
  const seen = new Set<string>();
  const push = (connection: MediaConnection | undefined, model: string | undefined) => {
    if (!connection?.media[kind] || !model) return;
    const key = `${connection.id}:${model}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push({ connection, model });
  };
  const saved = (choice: MediaSavedChoice | null | undefined) => {
    if (!choice?.credentialId) return;
    const connection = connections.find(
      (item) => item.id === choice.credentialId && item.media[kind],
    );
    push(connection, choice.modelId);
  };
  const matched =
    (preferred?.credentialId
      ? connections.find((item) => item.id === preferred.credentialId && item.media[kind])
      : undefined) ??
    (preferred?.provider
      ? connections.find((item) => item.provider === preferred.provider && item.media[kind])
      : undefined);

  if (primary) {
    saved(primary);
    for (const backup of backups) saved(backup);
    if (matched) push(matched, matched.media[kind]!.defaultModel.id);
  } else {
    if (matched) {
      const sameConnectionBackup = backups.find((item) => item.credentialId === matched.id);
      push(matched, sameConnectionBackup?.modelId ?? matched.media[kind]!.defaultModel.id);
    }
    for (const backup of backups) saved(backup);
  }
  for (const connection of connections) {
    if (connection.media[kind]) push(connection, connection.media[kind]!.defaultModel.id);
  }
  return results;
}

/** First candidate connection and model for a kind of media. */
export function mediaChoice(
  role: MediaModelRole,
  connections: MediaConnection[],
  chosen: MediaRoleSelection,
  preferred?: { credentialId?: string; provider?: string },
): { connection: MediaConnection; model: string } | undefined {
  return mediaChoices(role, connections, chosen, preferred)[0];
}

/** A transient OAuth refresh failure; must not silently fall back to the billed hosted provider. */
export class MediaConnectionRefreshError extends Error {
  constructor(connectionId: string, cause: unknown) {
    super(`Could not refresh media connection ${connectionId}`, { cause });
    this.name = "MediaConnectionRefreshError";
  }
}

/** Builds the connection's media provider from its stored key or OAuth sign-in; undefined once gone. */
async function connectionProvider(
  deps: MediaSourceDeps,
  scope: { userId: string; spaceId?: string },
  connectionId: string,
  models: { imageModel?: string; videoModel?: string },
): Promise<MediaGenerationProvider | undefined> {
  const connection = await deps.prisma.userModelCredential.findFirst({
    where: { id: connectionId, userId: scope.userId },
    select: { id: true, provider: true, secretId: true },
  });
  const media = connection && connectionMedia(connection.provider);
  if (!media) return undefined;
  const row = await deps.prisma.secret.findFirst({
    where: { id: connection.secretId, userId: scope.userId, spaceId: null },
  });
  if (!row) return undefined;
  const plaintext = await deps.secretStore.load(row.ciphertext, row.id);
  let secret: ReturnType<typeof parseModelSecret>;
  try {
    secret = parseModelSecret(plaintext);
  } catch {
    // A secret that decrypts but does not parse is as unusable as a removed connection.
    getLogger().warn("media.connection_secret_unreadable", { "media.connection_id": connectionId });
    return undefined;
  }
  if (secret.kind === "api_key") {
    return media.create({
      apiKey: secret.key,
      zeroDataRetention: secret.zeroDataRetention,
      ...models,
    });
  }
  if (secret.kind !== "oauth" || !media.supportsOAuth || secret.reconnectRequired) {
    return undefined;
  }
  if (scope.spaceId && canRefreshOAuth(deps)) {
    const spaceId = scope.spaceId;
    return withModelCredentialLock(connection.secretId, async () => {
      const lockedRow = await deps.prisma.secret.findFirst({
        where: { id: connection.secretId, userId: scope.userId, spaceId: null },
      });
      if (!lockedRow) return undefined;
      const stored = await deps.secretStore.load(lockedRow.ciphertext, lockedRow.id);
      try {
        const { apiKey } = await resolveStoredModelAuth(
          deps.prisma,
          deps.secretStore,
          { userId: scope.userId, spaceId },
          { id: connection.id, secretId: connection.secretId },
          stored,
          connection.provider,
        );
        return apiKey ? media.create({ apiKey, ...models }) : undefined;
      } catch (error) {
        if (error instanceof SecretStoreUnavailableError) throw error;
        if (isRetiredModelCredentialError(error)) return undefined;
        throw new MediaConnectionRefreshError(connectionId, error);
      }
    });
  }
  if (secret.credential.expires <= Date.now()) return undefined;
  return media.create({ apiKey: secret.credential.access, ...models });
}

/** The provider that made, or will keep checking, a video job saved with this source. */
export function mediaVideoProviderForSource(
  deps: MediaSourceDeps,
  userId: string,
  source: MediaSourceRecord,
  spaceId?: string,
): Promise<MediaGenerationProvider | undefined> {
  return source.kind === "hosted"
    ? Promise.resolve(deps.mediaGeneration)
    : connectionProvider(deps, { userId, spaceId }, source.connectionId, {
        videoModel: source.model,
      });
}

/**
 * Where a run's images and videos come from: the model the owner chose for each, else the
 * run's own model connection/provider when it makes it, else the newest connection that makes
 * it, else the deployment's provider.
 */
export async function resolveRunMediaSources(
  deps: MediaSourceDeps,
  scope: { userId: string; spaceId: string },
  preferred?: { credentialId?: string; provider?: string },
): Promise<RunMediaSources> {
  const connections = await mediaConnections(deps.prisma, scope.userId);
  // A choice can only name a connection, so without one there is nothing to read.
  const [image, video] = connections.length
    ? await Promise.all([
        appliedModelRole(deps.prisma, scope, "image"),
        appliedModelRole(deps.prisma, scope, "video"),
      ])
    : [null, null];
  const hosted = deps.mediaGeneration;
  const source = (
    role: MediaModelRole,
    chosen: ModelRoleSettings | null,
  ): MediaSource | undefined => {
    const kind = ROLE_KIND[role];
    const fallback = hosted?.capabilities[kind] ? { record: HOSTED, provider: hosted } : undefined;
    const candidates = mediaChoices(role, connections, chosen, preferred);
    if (!candidates.length) return fallback && (() => Promise.resolve(fallback));
    let resolved: Promise<ResolvedMediaSource | undefined> | undefined;
    return async () => {
      // A failed key lookup is not kept, so a later call in the same turn tries it again.
      resolved ??= (async () => {
        for (const { connection, model } of candidates) {
          const provider = await connectionProvider(
            deps,
            scope,
            connection.id,
            role === "image" ? { imageModel: model } : { videoModel: model },
          );
          if (provider) {
            return {
              record: { kind: "connection" as const, connectionId: connection.id, model },
              provider,
            };
          }
        }
        return fallback;
      })().catch((error: unknown) => {
        resolved = undefined;
        throw error;
      });
      return resolved;
    };
  };
  return { image: source("image", image), video: source("video", video) };
}
