import type {
  MediaModelChoice,
  MediaModelRole,
  MediaModelRoleView,
  MediaModelsView,
  ModelRoleChoice,
  ModelRoleSettings,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { ModelRoleTarget, PrismaClient } from "@rakazo/db";
import { getModelRole, updateModelRole } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { isMediaModelId } from "./images-api.js";
import type { MediaModelOption } from "./media-models.js";
import type { MediaConnection } from "./media-sources.js";
import { mediaChoice, mediaConnections, ROLE_KIND } from "./media-sources.js";

type ChoiceClient = Pick<
  PrismaClient,
  "userModelCredential" | "userModelRoleChoice" | "spaceModelRoleChoice"
>;

/** A media model that is not one the connection offers for that media. */
export class MediaModelUnavailableError extends ClientError {
  constructor() {
    super(
      "BAD_REQUEST",
      "This model is not available on that connection.",
      "media_model_unavailable",
    );
    this.name = "MediaModelUnavailableError";
  }
}

/**
 * The connection's models for the media, its default first when the list leaves it out.
 * `listed` is false when the catalog could not be read, leaving only the default.
 */
async function offeredModels(
  role: MediaModelRole,
  connection: MediaConnection,
): Promise<{ models: MediaModelOption[]; listed: boolean }> {
  const list = connection.media[ROLE_KIND[role]];
  if (!list) return { models: [], listed: true };
  const read = await bestEffort(`read the ${role} model catalog`, list.models());
  const models = read ?? [];
  return {
    models: models.some((model) => model.id === list.defaultModel.id)
      ? models
      : [list.defaultModel, ...models],
    listed: read !== undefined,
  };
}

function sameMediaChoice(a: MediaModelChoice, b: MediaModelChoice): boolean {
  return a.credentialId === b.credentialId && a.modelId === b.modelId;
}

async function roleView(
  role: MediaModelRole,
  connections: MediaConnection[],
  stored: ModelRoleSettings,
): Promise<MediaModelRoleView> {
  const kind = ROLE_KIND[role];
  const offering = connections.filter((connection) => connection.media[kind]);
  const lists = await Promise.all(
    offering.map(async (connection) => ({
      connection,
      models: (await offeredModels(role, connection)).models,
    })),
  );
  const options = lists.flatMap(({ connection, models }) =>
    models.map((model) => ({
      credentialId: connection.id,
      modelId: model.id,
      label: model.label,
      provider: connection.provider,
      connectionLabel: connection.label,
    })),
  );
  const byId = new Map(offering.map((connection) => [connection.id, connection]));
  const primary: MediaModelChoice | null =
    stored.primary?.credentialId && byId.has(stored.primary.credentialId)
      ? { credentialId: stored.primary.credentialId, modelId: stored.primary.modelId }
      : null;
  const backups: MediaModelChoice[] = [];
  for (const item of stored.backups) {
    if (!item.credentialId || !byId.has(item.credentialId)) continue;
    const entry = { credentialId: item.credentialId, modelId: item.modelId };
    if (primary && sameMediaChoice(primary, entry)) continue;
    if (backups.some((existing) => sameMediaChoice(existing, entry))) continue;
    backups.push(entry);
  }
  // Any saved model a catalog no longer lists stays visible in Settings.
  for (const entry of [...(primary ? [primary] : []), ...backups]) {
    if (!options.some((option) => sameMediaChoice(option, entry))) {
      const connection = byId.get(entry.credentialId)!;
      options.unshift({
        ...entry,
        label: entry.modelId,
        provider: connection.provider,
        connectionLabel: connection.label,
      });
    }
  }
  const choice = mediaChoice(role, connections, { primary, backups });
  if (!choice) return { options, selected: null, pinned: false, primary: null, backups: [] };
  const selected = { credentialId: choice.connection.id, modelId: choice.model };
  return { options, selected, pinned: primary !== null, primary, backups };
}

/** The image and video models the member's own connections offer, and the ones bots use. */
export async function mediaModelsView(
  prisma: ChoiceClient,
  target: ModelRoleTarget,
): Promise<MediaModelsView> {
  const [connections, image, video] = await Promise.all([
    mediaConnections(prisma, target.userId),
    getModelRole(prisma, target, "image"),
    getModelRole(prisma, target, "video"),
  ]);
  const [imageView, videoView] = await Promise.all([
    roleView("image", connections, image),
    roleView("video", connections, video),
  ]);
  return { image: imageView, video: videoView };
}

export type MediaModelUpdate =
  | MediaModelChoice
  | null
  | { primary?: MediaModelChoice | null; backups?: readonly MediaModelChoice[] };

async function validateMediaChoice(
  role: MediaModelRole,
  connections: MediaConnection[],
  choice: MediaModelChoice,
): Promise<ModelRoleChoice> {
  const connection = connections.find((item) => item.id === choice.credentialId);
  if (!connection?.media[ROLE_KIND[role]]) throw new MediaModelUnavailableError();
  const { models, listed } = await offeredModels(role, connection);
  // While the catalog is unreadable, a pick from an earlier list is kept rather than refused.
  if (
    listed ? !models.some((model) => model.id === choice.modelId) : !isMediaModelId(choice.modelId)
  )
    throw new MediaModelUnavailableError();
  return {
    provider: connection.provider,
    modelId: choice.modelId,
    credentialId: connection.id,
  };
}

/**
 * Saves the member's primary and/or ordered fallback models for one kind of media.
 * Passing `null` clears the pinned primary while leaving no fallbacks; passing a patch updates
 * only the provided fields (`primary: null` lets bots match their own provider first).
 */
export async function setMediaModel(
  prisma: PrismaClient,
  target: { userId: string; spaceId: string; scope?: ModelRoleTarget["scope"] },
  role: MediaModelRole,
  update: MediaModelUpdate,
): Promise<void> {
  if (update === null) {
    await updateModelRole(prisma, target, role, { primary: null, backups: [] });
    return;
  }
  const connections = await mediaConnections(prisma, target.userId);
  if ("credentialId" in update) {
    const primary = await validateMediaChoice(role, connections, update);
    await updateModelRole(prisma, target, role, { primary, backups: [] });
    return;
  }
  const patch: Partial<ModelRoleSettings> = {};
  if (update.primary !== undefined) {
    patch.primary =
      update.primary === null ? null : await validateMediaChoice(role, connections, update.primary);
  }
  if (update.backups !== undefined) {
    patch.backups = await Promise.all(
      update.backups.map((entry) => validateMediaChoice(role, connections, entry)),
    );
  }
  await updateModelRole(prisma, target, role, patch);
}
