import type { CloudAccountProvider } from "@rakazo/adapters";
import { cloudAccountProviders, isRecommendedCatalogModel } from "@rakazo/adapters";
import type { Actor, CloudAccount, CloudAccountConnect } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { deploymentModelChangesScope } from "@rakazo/db";
import {
  getComputerProviderSettings,
  updateComputerProviderSettings,
} from "../computers/computer-provider-config.js";
import {
  getDeploymentModelSettings,
  updateDeploymentModelSettings,
} from "../models/deployment-model-settings.js";
import type { RouterDeps } from "../router.js";

async function current(deps: RouterDeps, actor: Actor) {
  const [computers, model] = await Promise.all([
    getComputerProviderSettings(deps, actor),
    getDeploymentModelSettings(deps, actor),
  ]);
  const accounts = await Promise.all(
    cloudAccountProviders().flatMap((provider) => {
      const modelProvider = model.providers.find((entry) => entry.id === provider.modelProvider);
      const available =
        modelProvider &&
        computers.providers.some((entry) => entry.id === provider.computerProvider) &&
        deps.integrationSettings?.has(provider.integrationProvider);
      if (!available) return [];
      return [
        (async () => {
          const appsConnected = await deps.integrationSettings!.configured(
            provider.integrationProvider,
          );
          const account: CloudAccount = {
            id: provider.id,
            name: modelProvider.name,
            keyPlaceholder: provider.keyPlaceholder,
            connected:
              computers.provider === provider.computerProvider &&
              model.provider === provider.modelProvider &&
              appsConnected,
            inUse:
              computers.provider === provider.computerProvider ||
              model.provider === provider.modelProvider ||
              appsConnected,
            replaces: [
              ...(computers.provider !== "default" &&
              computers.provider !== provider.computerProvider
                ? (["computers"] as const)
                : []),
              ...(model.provider && model.provider !== provider.modelProvider
                ? (["model"] as const)
                : []),
            ],
          };
          return { provider, account, models: modelProvider.models };
        })(),
      ];
    }),
  );
  return { accounts, computers, model };
}

export async function listCloudAccounts(deps: RouterDeps, actor: Actor): Promise<CloudAccount[]> {
  return (await current(deps, actor)).accounts.map(({ account }) => account);
}

function find<T extends { provider: CloudAccountProvider }>(accounts: T[], id: string) {
  const found = accounts.find((entry) => entry.provider.id === id);
  if (!found) throw new ClientError("BAD_REQUEST", "This server cannot use that cloud account");
  return found;
}

/**
 * Saves one token as the server's computer provider, default model and app integrations, through
 * the same writes as their own settings, so each checks the token against its own service.
 */
export async function connectCloudAccount(
  deps: RouterDeps,
  actor: Actor,
  input: CloudAccountConnect,
  signal?: AbortSignal,
): Promise<CloudAccount[]> {
  const { accounts, model } = await current(deps, actor);
  const { provider, account, models } = find(accounts, input.provider);
  if (account.replaces.length && !input.replace)
    throw new ClientError("CONFLICT", "Confirm replacing the providers chosen before");
  // A model already chosen on this provider stays; otherwise the recommended one.
  const modelId =
    model.provider === provider.modelProvider && model.modelId
      ? model.modelId
      : (models.find((entry) => isRecommendedCatalogModel(provider.modelProvider, entry.id)) ??
          models[0])!.id;
  // First, so a token the cloud refuses is caught before anything is saved.
  await updateDeploymentModelSettings(
    deps,
    actor,
    { provider: provider.modelProvider, modelId, apiKey: input.token },
    signal,
  );
  void deps.events?.publishSpaceChange?.(deploymentModelChangesScope, "deploymentModel");
  try {
    await deps.integrationSettings!.save(
      { provider: provider.integrationProvider, [provider.integrationField]: input.token },
      {
        operationId: "cloud-account",
        traceId: "cloud-account",
        spaceId: actor.spaceId,
        userId: actor.userId,
        signal: signal ?? new AbortController().signal,
      },
      deps.jobs,
    );
  } catch (error) {
    if (signal?.aborted || error instanceof ClientError) throw error;
    throw new ClientError("BAD_REQUEST", "Could not verify app integration settings");
  }
  await updateComputerProviderSettings(deps, actor, {
    provider: provider.computerProvider,
    values: { [provider.computerField]: input.token },
  });
  return listCloudAccounts(deps, actor);
}

/** Puts back the server's own defaults for whichever of the three still use this cloud. */
export async function disconnectCloudAccount(
  deps: RouterDeps,
  actor: Actor,
  id: string,
  signal?: AbortSignal,
): Promise<CloudAccount[]> {
  const { accounts, computers, model } = await current(deps, actor);
  const { provider } = find(accounts, id);
  if (computers.provider === provider.computerProvider)
    await updateComputerProviderSettings(deps, actor, { provider: "default", values: {} });
  if (model.provider === provider.modelProvider) {
    await updateDeploymentModelSettings(deps, actor, { provider: null }, signal);
    void deps.events?.publishSpaceChange?.(deploymentModelChangesScope, "deploymentModel");
  }
  await deps.integrationSettings?.remove(provider.integrationProvider, deps.jobs);
  return listCloudAccounts(deps, actor);
}
