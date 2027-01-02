import type { Actor } from "@rakazo/contracts";
import { canonicalPiProviderId } from "@rakazo/contracts";
import { ClientError, modelPickerThinkingLevels } from "@rakazo/core";
import { ModelLockedError, readSpacePolicy } from "@rakazo/db";
import {
  connectablePersonalCli,
  personalCliAvailabilityError,
  validateDeploymentClaudeCodeModel,
} from "../cli-models/personal-cli-connections.js";
import { modelCredentialDto } from "../models/model-connect.js";
import {
  assertModelProviderAllowed,
  MODEL_PROVIDER_NOT_ALLOWED_ERROR,
  modelProviderAllowed,
  modelProviderAllowlist,
} from "../models/model-provider-allowlist.js";
import type { BotModelChangeDeps, ModelChoice } from "../models/model-selection.js";
import { readyModelConnection } from "../models/model-selection.js";
import { connectionModelSettings } from "../models/model-settings.js";
import { codexLiveModel, withLiveFields } from "../runtime/pi/models/pi-codex-catalog.js";
import { liveCatalogEntry } from "../runtime/pi/models/pi-live-catalog.js";
import { listPiCatalog } from "../runtime/pi/models/pi-models.js";
import { CHATGPT_OAUTH_PROVIDER } from "../runtime/pi/models/pi-oauth.js";

type RoutineModelDeps = Pick<BotModelChangeDeps, "prisma" | "secretStore" | "codexCatalog"> &
  Pick<Parameters<typeof personalCliAvailabilityError>[1], "billingEnabled" | "hostEligible"> & {
    mcpAllowPrivateEndpoint?: boolean;
    deployment?: { provider: string; model: string } | null;
  };

/** A partial edit keeps the other half of the model, but effort belongs to that exact model. */
export function routineModelPatch(input: Partial<ModelChoice>, existing?: ModelChoice) {
  const modelProvider =
    input.modelProvider === undefined ? (existing?.modelProvider ?? null) : input.modelProvider;
  const modelId = input.modelId === undefined ? (existing?.modelId ?? null) : input.modelId;
  if (Boolean(modelProvider) !== Boolean(modelId)) {
    throw new ClientError(
      "BAD_REQUEST",
      "Model provider and model id must both be set or both cleared",
    );
  }
  if (!modelId && input.thinkingLevel)
    throw new ClientError("BAD_REQUEST", "Pick a model for this routine first");
  const changed =
    canonicalPiProviderId(modelProvider ?? "") !==
      canonicalPiProviderId(existing?.modelProvider ?? "") ||
    modelId !== (existing?.modelId ?? null);
  const thinkingLevel = !modelId
    ? null
    : input.thinkingLevel === undefined
      ? changed
        ? null
        : (existing?.thinkingLevel ?? null)
      : input.thinkingLevel;
  return {
    patch: { modelProvider, modelId, thinkingLevel },
    validate: Boolean(
      modelId && (changed || (thinkingLevel && thinkingLevel !== existing?.thinkingLevel)),
    ),
  };
}

/** Deployment CLI pins are served without a personal credential, including on retries. */
export async function routineModelConnection(
  deps: RoutineModelDeps,
  actor: Pick<Actor, "spaceId" | "userId">,
  provider: string,
  modelId: string,
  thinkingLevel?: string | null,
) {
  if (!modelProviderAllowed(modelProviderAllowlist(), provider)) {
    return { error: MODEL_PROVIDER_NOT_ALLOWED_ERROR };
  }
  if (connectablePersonalCli(provider)) {
    if (!deps.billingEnabled) {
      const host = await validateDeploymentClaudeCodeModel(deps, {
        provider,
        model: modelId,
        thinkingLevel,
      });
      if (host) return host.ok ? { deployment: true, credential: null } : { error: host.error };
    }
    const error = await personalCliAvailabilityError(provider, deps);
    if (error) return { error };
  }
  return readyModelConnection(deps.prisma, deps.secretStore, actor, provider, modelId, {
    codexCatalog: deps.codexCatalog,
    allowPrivateEndpoint: deps.mcpAllowPrivateEndpoint,
  });
}

/** Both human and tool edits run on the routine owner's own connected models. */
export async function assertRoutineModelChoice(
  deps: RoutineModelDeps,
  actor: Pick<Actor, "spaceId" | "userId">,
  choice: Partial<ModelChoice>,
) {
  const { modelId, thinkingLevel } = choice;
  if (!choice.modelProvider || !modelId) return;
  const provider = canonicalPiProviderId(choice.modelProvider);
  assertModelProviderAllowed(provider);
  if ((await readSpacePolicy(deps.prisma, actor.spaceId)).model) throw new ModelLockedError();
  const connection = await routineModelConnection(deps, actor, provider, modelId, thinkingLevel);
  if ("deployment" in connection) return;
  if (!connection.credential) throw new ClientError("BAD_REQUEST", connection.error);
  if (!thinkingLevel) return;
  const { credential, secret } = connection;
  const bundled = listPiCatalog().find(
    (entry) => entry.provider === provider && entry.id === modelId,
  );
  const entry =
    bundled ??
    liveCatalogEntry(
      provider,
      modelId,
      connectionModelSettings(secret, provider, modelId, credential),
    );
  const live =
    entry && provider === CHATGPT_OAUTH_PROVIDER
      ? await codexLiveModel(deps.codexCatalog, actor.userId, secret, modelId)
      : undefined;
  const levels = modelPickerThinkingLevels(
    modelCredentialDto(credential, secret),
    entry && live ? withLiveFields(entry, live, !bundled) : entry,
    modelId,
  );
  if (!levels.some((level) => level === thinkingLevel)) {
    throw new ClientError(
      "BAD_REQUEST",
      levels.length
        ? `Thinking level must be one of: ${levels.join(", ")}`
        : "This model has no thinking levels.",
    );
  }
}
