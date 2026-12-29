import type { SecretCleanup } from "@rakazo/adapters";
import {
  adminDeploymentModel,
  assertModelProviderAllowed,
  cleanUpUnsavedSecret,
  DEPLOYMENT_MODEL_RECORD,
  deploymentModelProviders,
  finishSecretCleanup,
  loadAdminDeploymentConnection,
  modelCreditOfferings,
  prepareOpenAiCompatibleConnect,
  recordSecretCleanup,
  savedSecretIn,
  verifyCatalogProviderApiKey,
  verifyOpenAiCompatibleApiKey,
} from "@rakazo/adapters";
import type { Actor, DeploymentModelSettings, DeploymentModelUpdate } from "@rakazo/contracts";
import {
  assertHeaderSafeApiKey,
  canonicalPiProviderId,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  usableModelId,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { Prisma, recordSecurityEvent, runAsSystem, withTransactionRetry } from "@rakazo/db";
import { requireAdmin } from "../auth/admins.js";
import type { RouterDeps } from "../router.js";
import { modelConnectionRefusal } from "./model-credentials.js";

export type DeploymentModelSettingsDeps = Pick<
  RouterDeps,
  "prisma" | "secrets" | "jobs" | "billing" | "modelConnectionFetch" | "modelConnectionCheck"
> & { env: Pick<RouterDeps["env"], "adminEmails" | "mcpAllowPrivateEndpoint"> };

const SAVED = {
  deploymentModelProvider: true,
  deploymentModelId: true,
  deploymentModelCredentialCipher: true,
  modelCreditsEnabled: true,
} as const;

type SavedSettings = Prisma.DeploymentSettingsGetPayload<{ select: typeof SAVED }>;

function available(
  deps: DeploymentModelSettingsDeps,
  saved: Pick<SavedSettings, "modelCreditsEnabled"> | null,
) {
  return (
    !deps.billing?.modelCreditsEnabled && !saved?.modelCreditsEnabled && !modelCreditOfferings()
  );
}

async function view(
  deps: DeploymentModelSettingsDeps,
  saved: SavedSettings | null,
): Promise<DeploymentModelSettings> {
  const canSet = available(deps, saved);
  const active = canSet ? adminDeploymentModel(saved) : null;
  const endpoint =
    active?.provider === OPENAI_COMPATIBLE_PROVIDER_ID
      ? await loadAdminDeploymentConnection(deps.secrets, active.cipher)
      : undefined;
  return {
    baseUrl: endpoint?.baseUrl,
    ...(endpoint?.cacheCapabilities ? { cacheCapabilities: endpoint.cacheCapabilities } : {}),
    provider: active?.provider ?? null,
    modelId: active?.modelId ?? null,
    keySaved: endpoint ? Boolean(endpoint.apiKey) : Boolean(saved?.deploymentModelCredentialCipher),
    providers: canSet ? deploymentModelProviders() : [],
  };
}

function readSaved(deps: DeploymentModelSettingsDeps) {
  return runAsSystem("read the deployment's default model", () =>
    deps.prisma.deploymentSettings.findUnique({ where: { id: "default" }, select: SAVED }),
  );
}

export async function getDeploymentModelSettings(
  deps: DeploymentModelSettingsDeps,
  actor: Actor,
): Promise<DeploymentModelSettings> {
  await requireAdmin(deps, actor.userId);
  return view(deps, await readSaved(deps));
}

/**
 * Sets the model members without their own run on, with the key that pays for it, or goes back
 * to the environment's. Runs read it when they start, so no restart is needed.
 */
export async function updateDeploymentModelSettings(
  deps: DeploymentModelSettingsDeps,
  actor: Actor,
  input: DeploymentModelUpdate,
  signal?: AbortSignal,
): Promise<DeploymentModelSettings> {
  await requireAdmin(deps, actor.userId);
  const { data, keptSecret } =
    input.provider === null
      ? {
          keptSecret: null,
          data: {
            deploymentModelProvider: null,
            deploymentModelId: null,
            deploymentModelCredentialCipher: null,
          },
        }
      : await prepareModel(deps, actor, input, signal);
  const newSecret =
    !keptSecret && data.deploymentModelCredentialCipher
      ? deploymentSecret(data.deploymentModelCredentialCipher)
      : undefined;

  const result = await withTransactionRetry(() =>
    runAsSystem("update the deployment model", () =>
      deps.prisma.$transaction(
        async (tx) => {
          const current = await tx.deploymentSettings.findUnique({
            where: { id: "default" },
            select: SAVED,
          });
          const before = current?.deploymentModelCredentialCipher;
          if (input.provider === null && !before) return { saved: current };
          if (input.provider !== null && !available(deps, current)) {
            throw new ClientError("BAD_REQUEST", "This server's model is set by its operator");
          }
          if (keptSecret && before !== keptSecret) {
            throw new ClientError("CONFLICT", "The model settings changed. Try again.");
          }
          if (
            keptSecret &&
            current?.deploymentModelProvider === data.deploymentModelProvider &&
            current?.deploymentModelId === data.deploymentModelId
          )
            return { saved: current };
          await tx.deploymentSettings.upsert({
            where: { id: "default" },
            create: { id: "default", ...data },
            update: data,
          });
          if (newSecret) await savedSecretIn(deps, tx, newSecret.ref);
          const cleanup =
            before && before !== data.deploymentModelCredentialCipher
              ? deploymentSecret(before)
              : undefined;
          if (cleanup) await recordSecretCleanup(deps, tx, cleanup);
          return {
            saved: { ...data, modelCreditsEnabled: current?.modelCreditsEnabled ?? false },
            cleanup,
            event: {
              type:
                input.provider === null
                  ? ("credential.deleted" as const)
                  : before
                    ? ("credential.changed" as const)
                    : ("credential.created" as const),
              userId: actor.userId,
              spaceId: actor.spaceId,
              metadata: {
                procedure: "models.deployment.update",
                kind: "deployment_model",
                provider: data.deploymentModelProvider ?? current?.deploymentModelProvider ?? null,
              },
            },
          };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    ),
  ).catch(async (error: unknown) => {
    if (newSecret) await cleanUpUnsavedSecret(deps, newSecret);
    throw error;
  });
  if (result.event) await recordSecurityEvent(result.event);
  if (result.cleanup) await finishSecretCleanup(deps, result.cleanup);
  return view(deps, result.saved);
}

async function prepareModel(
  deps: DeploymentModelSettingsDeps,
  actor: Actor,
  input: Exclude<DeploymentModelUpdate, { provider: null }>,
  signal?: AbortSignal,
) {
  const previous = await readSaved(deps);
  if (!available(deps, previous))
    throw new ClientError("BAD_REQUEST", "This server's model is set by its operator");
  assertModelProviderAllowed(input.provider);
  const provider = deploymentModelProviders().find(
    (entry) => canonicalPiProviderId(entry.id) === canonicalPiProviderId(input.provider),
  );
  if (!provider) throw new ClientError("BAD_REQUEST", "Choose a provider that connects with a key");
  const previousCipher =
    previous?.deploymentModelProvider === provider.id
      ? previous.deploymentModelCredentialCipher
      : null;
  let plaintext: string | undefined;
  if (provider.customEndpoint) {
    if (!usableModelId(input.modelId)) throw new ClientError("BAD_REQUEST", "Enter a model ID");
    const previousConnection = previousCipher
      ? await loadAdminDeploymentConnection(deps.secrets, previousCipher)
      : undefined;
    const saved = !input.apiKey ? previousConnection : undefined;
    try {
      const endpoint = prepareOpenAiCompatibleConnect(input, {
        allowPrivate: deps.env.mcpAllowPrivateEndpoint,
      });
      assertHeaderSafeApiKey(endpoint.apiKey);
      const nextCacheCapabilities =
        input.cacheCapabilities !== undefined
          ? input.cacheCapabilities
          : previousConnection?.cacheCapabilities;
      const cacheChanged =
        Boolean(nextCacheCapabilities?.sessionAffinity) !==
        Boolean(previousConnection?.cacheCapabilities?.sessionAffinity);
      const endpointChanged = saved?.baseUrl !== endpoint.baseUrl;
      if (endpointChanged) {
        await verifyOpenAiCompatibleApiKey(endpoint, deps.modelConnectionFetch, signal);
      }
      if (endpointChanged || cacheChanged) {
        plaintext = JSON.stringify({
          kind: "openai_compatible",
          baseUrl: endpoint.baseUrl,
          apiKey: endpoint.apiKey ?? previousConnection?.apiKey,
          ...(nextCacheCapabilities ? { cacheCapabilities: nextCacheCapabilities } : {}),
        });
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      throw modelConnectionRefusal(error, { apiKey: input.apiKey });
    }
  } else {
    if (!provider.models.some((model) => model.id === input.modelId))
      throw new ClientError("BAD_REQUEST", "Unknown model for this provider");
    if (input.apiKey) {
      await verifyKey(deps, provider.id, input.modelId, input.apiKey, signal);
      plaintext = JSON.stringify({ kind: "api_key", key: input.apiKey });
    } else if (previousCipher && previous?.deploymentModelId !== input.modelId) {
      const { apiKey } = await loadAdminDeploymentConnection(deps.secrets, previousCipher);
      if (!apiKey) throw new ClientError("BAD_REQUEST", "Enter an API key");
      await verifyKey(deps, provider.id, input.modelId, apiKey, signal);
    }
  }
  let cipher = previousCipher;
  if (plaintext) {
    const sealed = await deps.secrets.put(
      plaintext,
      {
        operationId: "deployment-model",
        traceId: "deployment-model",
        spaceId: actor.spaceId,
        userId: actor.userId,
        signal: signal ?? new AbortController().signal,
      },
      { recordId: DEPLOYMENT_MODEL_RECORD },
    );
    cipher = sealed.ciphertext;
  }
  if (!cipher) throw new ClientError("BAD_REQUEST", "Enter an API key");
  return {
    keptSecret: plaintext ? null : cipher,
    data: {
      deploymentModelProvider: provider.id,
      deploymentModelId: input.modelId,
      deploymentModelCredentialCipher: cipher,
    },
  };
}

/** The same checks a member's own key gets before it is saved. */
async function verifyKey(
  deps: DeploymentModelSettingsDeps,
  provider: string,
  modelId: string,
  apiKey: string,
  signal?: AbortSignal,
) {
  try {
    await verifyCatalogProviderApiKey({ provider, apiKey }, deps.modelConnectionFetch, signal);
    await deps.modelConnectionCheck?.(
      { provider, id: modelId, apiKey },
      { fetch: deps.modelConnectionFetch, signal },
    );
  } catch (error) {
    // A cancelled save is not a rejected key.
    if (signal?.aborted) throw error;
    throw modelConnectionRefusal(error, { apiKey });
  }
}

function deploymentSecret(ref: string): SecretCleanup {
  return { kind: "deployment_model", recordId: DEPLOYMENT_MODEL_RECORD, ref };
}
