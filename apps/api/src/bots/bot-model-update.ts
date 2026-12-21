import { listPiCatalog, validateBotModelChange } from "@rakazo/adapters";
import type { Actor, ModelCatalogEntry } from "@rakazo/contracts";
import { ClientError, catalogEntryFor } from "@rakazo/core";
import type { Bot, PrismaClient } from "@rakazo/db";
import { botModelCredentialAfter, readSpacePolicy } from "@rakazo/db";

class InvalidBotModelSettingsError extends ClientError {
  constructor(message: string) {
    super("BAD_REQUEST", message);
  }
}

type ModelSettings = Pick<Bot, "modelProvider" | "modelId" | "modelCredentialId" | "thinkingLevel">;

/** Validate only the model settings a bot update actually changes, refusing what the member cannot run. */
export async function validateBotModelUpdate(
  prisma: Pick<PrismaClient, "spacePolicy">,
  deps: Parameters<typeof validateBotModelChange>[0],
  actor: Pick<Actor, "userId" | "spaceId">,
  existing: ModelSettings,
  input: Partial<ModelSettings>,
) {
  const { modelProvider, modelId, thinkingLevel } = existing;
  const savedConnection = existing.modelCredentialId ?? null;
  const provider = input.modelProvider === undefined ? modelProvider : input.modelProvider;
  const model = input.modelId === undefined ? modelId : input.modelId;
  const credentialId = botModelCredentialAfter(
    { ...existing, modelCredentialId: savedConnection },
    {
      modelProvider: provider,
      modelId: model,
      modelCredentialId: input.modelCredentialId,
    },
  );
  const sameSelection = provider === modelProvider && model === modelId;
  const sameModel = sameSelection && credentialId === savedConnection;
  // Profile forms can resend the saved level. An unchanged override needs neither
  // a credential lookup nor another write.
  const level =
    sameModel && input.thinkingLevel === thinkingLevel ? undefined : input.thinkingLevel;
  // Under a lock the Space already runs its locked model, so only a level is checked against it.
  const locked = (await readSpacePolicy(prisma, actor.spaceId)).model;
  const lockedModel = locked && {
    provider: locked.provider,
    model: locked.modelId,
    credentialId: null,
  };
  const result = await validateBotModelChange(deps, {
    ...actor,
    ...(lockedModel ?? { provider, model, credentialId }),
    thinkingLevel: level,
    current: lockedModel ?? {
      provider: modelProvider,
      model: modelId,
      credentialId: savedConnection,
    },
  });
  if (!result.ok) throw new InvalidBotModelSettingsError(result.error);
  const modelChange =
    locked || sameSelection ? undefined : modelChangeNotice(listPiCatalog(), provider, model);
  return {
    modelChange,
    modelPatch: sameModel
      ? undefined
      : { modelProvider: provider, modelId: model, modelCredentialId: credentialId },
    thinkingLevel: level,
  };
}

/**
 * The notice a model switch leaves in the chat. Never publish a private connection name or a
 * custom endpoint's model ID to a shared chat: placeholder entries, such as declared custom
 * vision models, are labelled with their raw ID.
 */
export function modelChangeNotice(
  catalog: readonly Pick<ModelCatalogEntry, "provider" | "id" | "label" | "placeholder">[],
  provider: string | null,
  model: string | null,
) {
  // null switches to the default model; an omitted name is not public.
  if (!provider || !model) return { kind: "model_change" as const, name: null };
  const entry = catalogEntryFor(catalog, provider, model);
  return {
    kind: "model_change" as const,
    ...(entry && !entry.placeholder && { name: entry.label }),
  };
}
