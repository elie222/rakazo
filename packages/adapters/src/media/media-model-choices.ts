import type {
  MediaModelChoice,
  MediaModelRole,
  MediaModelRoleView,
  MediaModelsView,
} from "@rakazo/contracts";
import { distinctConnectionNames } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { ModelRoleTarget, ModelRoleWriteTarget, PrismaClient } from "@rakazo/db";
import { getModelRole, updateModelRole } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { isMediaModelId } from "./images-api.js";
import type { MediaModelOption } from "./media-models.js";
import type { MediaConnection } from "./media-sources.js";
import {
  hasOrganizationMainModel,
  isDisabledMediaChoice,
  MEDIA_MODEL_DISABLED_PROVIDER,
  mainModelMediaChoice,
  mediaChoice,
  mediaConnections,
  ROLE_KIND,
} from "./media-sources.js";

type ChoiceClient = Pick<
  PrismaClient,
  "userModelCredential" | "userModelRoleChoice" | "spaceModelRoleChoice"
> &
  Partial<Pick<PrismaClient, "spaceMember">>;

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
 * A manual alias travels only in the JSON body and need not match a catalog ID.
 */
async function offeredModels(
  role: MediaModelRole,
  connection: MediaConnection,
): Promise<{ models: MediaModelOption[]; accepts: (id: string) => boolean }> {
  const list = connection.media[ROLE_KIND[role]];
  if (!list) return { models: [], accepts: () => false };
  if (list === "manual")
    return { models: [], accepts: (id) => Boolean(id.trim()) && !/\p{Cc}/u.test(id) };
  const read = await bestEffort(`read the ${role} model catalog`, list.models());
  const models = read?.some((model) => model.id === list.defaultModel.id)
    ? read
    : [list.defaultModel, ...(read ?? [])];
  return {
    models,
    // Keep a pick from an earlier list when the catalog cannot be read.
    accepts: read ? (id) => models.some((model) => model.id === id) : isMediaModelId,
  };
}

async function roleView(
  role: MediaModelRole,
  connections: MediaConnection[],
  chosen: { provider?: string; credentialId?: string; modelId: string } | null,
  main: { provider?: string; credentialId?: string; modelId: string } | null,
): Promise<MediaModelRoleView> {
  const offering = connections.filter((connection) => connection.media[ROLE_KIND[role]]);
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
  const manual = offering.filter((connection) => connection.media[ROLE_KIND[role]] === "manual");
  const names = distinctConnectionNames(
    manual.map(({ id, label }) => [id, label]),
    options.map((option) => option.connectionLabel),
  );
  const customConnections = manual.map(({ id, provider }) => ({
    credentialId: id,
    provider,
    connectionLabel: names.get(id)!,
  }));
  const usesMainModel = Boolean(mainModelMediaChoice(role, connections, main));
  const view = {
    options,
    ...(customConnections.length ? { customConnections } : {}),
  };
  if (isDisabledMediaChoice(chosen) || (!chosen && usesMainModel)) {
    return { ...view, selected: null, ...(usesMainModel ? { usesMainModel: true } : {}) };
  }
  const choice = mediaChoice(role, connections, chosen, main);
  if (!choice) return { ...view, selected: null };
  const selected = { credentialId: choice.connection.id, modelId: choice.model };
  // A chosen model a catalog no longer lists stays visible as what bots still use.
  if (
    !options.some(
      (option) =>
        option.credentialId === selected.credentialId && option.modelId === selected.modelId,
    )
  )
    options.unshift({
      ...selected,
      label: selected.modelId,
      provider: choice.connection.provider,
      connectionLabel: names.get(choice.connection.id) ?? choice.connection.label,
    });
  return { ...view, selected, ...(usesMainModel ? { usesMainModel: true } : {}) };
}

/** The image and video models the member's own connections offer, and the ones bots use. */
export async function mediaModelsView(
  prisma: ChoiceClient,
  target: ModelRoleTarget,
): Promise<MediaModelsView> {
  const [connections, orgMain, main, image, video] = await Promise.all([
    mediaConnections(prisma, target),
    target.scope === "space" ? hasOrganizationMainModel(prisma, target) : Promise.resolve(false),
    getModelRole(prisma, target, "main"),
    getModelRole(prisma, target, "image"),
    getModelRole(prisma, target, "video"),
  ]);
  const effectiveMain = orgMain ? null : main.primary;
  const [imageView, videoView] = await Promise.all([
    roleView("image", connections, image.primary, effectiveMain),
    roleView("video", connections, video.primary, effectiveMain),
  ]);
  return { image: imageView, video: videoView };
}

/** Saves or clears the member's model for one kind of media. */
export async function setMediaModel(
  prisma: PrismaClient,
  target: ModelRoleWriteTarget,
  role: MediaModelRole,
  choice: MediaModelChoice | null,
): Promise<void> {
  if (choice === null) {
    await updateModelRole(prisma, target, role, {
      primary: {
        provider: MEDIA_MODEL_DISABLED_PROVIDER,
        modelId: MEDIA_MODEL_DISABLED_PROVIDER,
      },
      backups: [],
    });
    return;
  }
  const connection = (await mediaConnections(prisma, target)).find(
    (item) => item.id === choice.credentialId,
  );
  if (!connection?.media[ROLE_KIND[role]]) throw new MediaModelUnavailableError();
  const { accepts } = await offeredModels(role, connection);
  if (!accepts(choice.modelId)) throw new MediaModelUnavailableError();
  await updateModelRole(prisma, target, role, {
    primary: {
      provider: connection.provider,
      modelId: choice.modelId,
      credentialId: connection.id,
    },
    backups: [],
  });
}
