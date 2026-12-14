import { validateBotModelChange } from "@autobots/adapters";
import type { Actor } from "@autobots/contracts";
import { ClientError } from "@autobots/core";
import type { Bot } from "@autobots/db";
import { botModelCredentialAfter } from "@autobots/db";

class InvalidBotModelSettingsError extends ClientError {
  constructor(message: string) {
    super("BAD_REQUEST", message);
  }
}

type ModelSettings = Pick<Bot, "modelProvider" | "modelId" | "modelCredentialId" | "thinkingLevel">;

/** Validate only the model settings a bot update actually changes. */
export async function validateBotModelUpdate(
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
  const sameModel =
    provider === modelProvider && model === modelId && credentialId === savedConnection;
  // Profile forms can resend the saved level. An unchanged override needs neither
  // a credential lookup nor another write.
  const level =
    sameModel && input.thinkingLevel === thinkingLevel ? undefined : input.thinkingLevel;
  const result = await validateBotModelChange(deps, {
    ...actor,
    provider,
    model,
    thinkingLevel: level,
    credentialId,
    current: { provider: modelProvider, model: modelId, credentialId: savedConnection },
  });
  if (!result.ok) throw new InvalidBotModelSettingsError(result.error);
  return {
    modelPatch: sameModel
      ? undefined
      : { modelProvider: provider, modelId: model, modelCredentialId: credentialId },
    thinkingLevel: level,
  };
}
