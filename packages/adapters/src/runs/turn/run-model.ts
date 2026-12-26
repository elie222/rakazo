import { hash } from "node:crypto";
import { modelCreditBillingEnabled } from "../../model-credits/billing-enabled.js";

export { modelCreditBillingEnabled } from "../../model-credits/billing-enabled.js";

import type {
  AgentModelOAuthCredential,
  AgentRunRequest,
  AgentRuntime,
  ModelBilling,
  ModelCredentialFailedState,
  ModelCredentialRetireReason,
} from "@rakazo/adapter-kit";
import {
  canonicalPiProviderId,
  creditOfferingFromConnectionId,
  OPENAI_COMPATIBLE_PROVIDER_ID,
} from "@rakazo/contracts";
import { ClientError, MISSING_MODEL_RUN_ERROR, savedThinkingLevel } from "@rakazo/core";
import { readSpacePolicy } from "@rakazo/db";
import { agentCli } from "../../cli-models/agent-clis.js";
import {
  approvedModelCreditOffering,
  modelCreditOfferings,
} from "../../model-credits/offerings.js";
import { approvedModelCreditMaterial } from "../../model-credits/routing.js";
import { hostedModelCreditObserver } from "../../models/credits/model-credit-observer.js";
import type { SavedDeploymentModel } from "../../models/deployment-model.js";
import {
  loadAdminDeploymentConnection,
  matchingAdminDeploymentModel,
  resolveDeploymentModel,
} from "../../models/deployment-model.js";
import {
  CLOUDFLARE_AI_GATEWAY_CONFIG_MESSAGE,
  CLOUDFLARE_WORKERS_AI_PROVIDER_ID,
  cloudflareModelConfigMessage,
  cloudflareProviderEnv,
} from "../../models/endpoints/cloudflare-ai-gateway.js";
import { resolveCodexCyberAccessProgram } from "../../models/endpoints/codex-model-fields.js";
import { assertAllowedOpenAiCompatibleUrl } from "../../models/endpoints/openai-compatible-url.js";
import { readModelCredential } from "../../models/model-credential-read.js";
import {
  kickModelCredentialRefresh,
  persistRefreshedModelCredential,
  refreshStoredModelCredential,
  resolveStoredModelAuth,
  retireToReconnectMarker,
  withModelCredentialLock,
} from "../../models/model-credential-refresh.js";
import {
  MODEL_PROVIDER_NOT_ALLOWED_ERROR,
  modelProviderAllowed,
  modelProviderAllowlist,
} from "../../models/model-provider-allowlist.js";
import {
  memberHoldsUnspentCreditGrant,
  ORGANIZATION_MODEL_CONNECTION_PREFIX,
  requireConfiguredModel,
  resolveMemberMainModel,
  selectConfiguredModel,
  selectedOrganizationModelConnection,
} from "../../models/model-roles.js";
import type { StoredModelSecret } from "../../models/model-secret.js";
import {
  modelBilling,
  parseModelSecret,
  revokedCliSecretId,
  secretValuesToRedact,
} from "../../models/model-secret.js";
import {
  enabledOpenAiCompatibleModelIds,
  findConnectedModelCredential,
  hasHostedModelCredits,
  isCatalogModelChoice,
  ModelConnectionGoneError,
  PINNED_PROVIDER_NOT_CONNECTED,
  UNKNOWN_PROVIDER_MODEL,
  UnavailableModelForAuthError,
  validateConnectedModelChoice,
  validateModelAuthAvailability,
} from "../../models/model-selection.js";
import { connectionModelSettings } from "../../models/model-settings.js";
import { scheduledRunNonce } from "../../routines/routine-coalescing.js";
import { codexLiveModel } from "../../runtime/pi/models/pi-codex-catalog.js";
import { LOCAL_PROVIDER_ID } from "../../runtime/pi/models/pi-local-provider.js";
import { creditsCanPriceModel } from "../../runtime/pi/models/pi-models.js";
import {
  CHATGPT_OAUTH_PROVIDER,
  RetiredModelCredentialError,
} from "../../runtime/pi/models/pi-oauth.js";
import type { FleetPrepareDeps } from "../../tools/fleet-tools.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";

export function runtimeFallbackModel(runtime: AgentRuntime) {
  return runtime.describe().capabilities.scripted ? { provider: "scripted", id: "scripted" } : null;
}

export { isTerminalModelSetupError, modelSetupFailureReason } from "./model-setup-errors.js";

export async function fleetPrepareDeps(
  deps: ExecutorDeps,
  scope: { userId: string; spaceId: string },
): Promise<FleetPrepareDeps> {
  const hostedProvider = (await modelCreditBillingEnabled(deps))
    ? resolveDeploymentModel().provider
    : undefined;
  return {
    prisma: deps.prisma,
    ...(deps.inboundEmailDomain ? { inboundEmailDomain: deps.inboundEmailDomain } : {}),
    modelChange: {
      hostedProvider,
      secretStore: deps.secretStore,
      codexCatalog: deps.codexCatalog,
      refreshExpiredCredential: (credentialScope, secretId, provider) =>
        kickModelCredentialRefresh(
          deps.prisma,
          deps.secretStore,
          credentialScope,
          secretId,
          provider,
        ),
      defaultModel: async () => {
        const [main, settings] = await Promise.all([
          resolveMemberMainModel(deps, scope),
          deps.prisma.deploymentSettings.findUnique({ where: { id: "default" } }),
        ]);
        const selected = selectConfiguredModel({
          override: null,
          overrideCredential: null,
          main,
          hostedProvider,
          defaults: {
            settings,
            deployment: deps.deploymentModelConfigured ? resolveDeploymentModel() : null,
            unspentCreditGrant:
              Boolean(hostedProvider) && (await memberHoldsUnspentCreditGrant(deps.prisma, scope)),
          },
        });
        return { provider: selected.provider ?? null, model: selected.id ?? null };
      },
    },
  };
}

function operatorModelKey(deps: ExecutorDeps, provider: string) {
  return provider === resolveDeploymentModel().provider ? deps.deploymentModelKey : undefined;
}

/**
 * A run can afford a longer catalog wait than the models.list read bound — the
 * account answer decides whether a statically excluded model is allowed at all.
 * Still bounded well under the fetch's own abort timeout.
 */
const CODEX_LIVE_RUN_WAIT_MS = 8_000;

// Listed connections serve enabled ids and their space default; legacy connections serve any id.
function assertCompatibleModelEnabled(
  credential: { provider: string; defaultModel?: string | null },
  secret: StoredModelSecret,
  modelId: string,
) {
  if (credential.provider !== OPENAI_COMPATIBLE_PROVIDER_ID) return;
  if (secret.kind !== "openai_compatible") return;
  if (secret.enabledModelIds !== undefined) {
    if (!enabledOpenAiCompatibleModelIds(secret, credential.defaultModel).includes(modelId)) {
      throw new UnavailableModelForAuthError(UNKNOWN_PROVIDER_MODEL);
    }
    return;
  }
}

export async function resolveModelKey(...args: Parameters<typeof resolveModelKeyMaterial>) {
  const [deps, userId, spaceId, , provider] = args;
  const selectedConnection = args[7]?.connectionId;
  if (selectedConnection?.startsWith(ORGANIZATION_MODEL_CONNECTION_PREFIX)) {
    return resolveOrganizationModelKey(
      deps,
      { userId, spaceId },
      selectedConnection,
      provider,
      args[5],
      args[6],
    );
  }
  const operatorFunded = args[7]?.operatorFunded === true;
  if (operatorFunded && (args[3] || args[7]?.creditOfferingId || args[7]?.requireStoredSecret))
    throw new UnavailableModelForAuthError("Conflicting model funding sources");
  const billingEnabled = !operatorFunded && (await modelCreditBillingEnabled(deps));
  const scope = { userId, spaceId };
  if (
    modelCreditOfferings() &&
    !args[3] &&
    args[7]?.requireStoredSecret &&
    !args[7]?.creditOfferingId
  )
    throw new UnavailableModelForAuthError("Selected personal connection is unavailable");
  if (!args[3] && billingEnabled && (await hasHostedModelCredits(deps.prisma, scope, provider))) {
    args[3] = null;
    // Funded managed backups use deployment credentials just like the primary.
    args[7] = { ...args[7], requireStoredSecret: false };
  }
  const creditOfferingId = args[7]?.creditOfferingId;
  if (creditOfferingId) {
    if (
      args[3] ||
      !billingEnabled ||
      approvedModelCreditOffering(provider, args[5])?.id !== creditOfferingId ||
      !(await hasHostedModelCredits(deps.prisma, scope, provider, true))
    )
      throw new UnavailableModelForAuthError("Selected credit offering is unavailable");
    args[7] = { ...args[7], requireStoredSecret: false };
  }
  const credential = args[3];
  const material = await resolveModelKeyMaterial(...args);
  const deployment = resolveDeploymentModel();
  // Local and compatible endpoints can intentionally be keyless. Host auth is
  // allowed only for the deployment provider that explicitly opted into it.
  const keyless =
    provider === LOCAL_PROVIDER_ID ||
    (provider === OPENAI_COMPATIBLE_PROVIDER_ID && Boolean(material.baseUrl)) ||
    material.cliConnection === true ||
    (provider === "scripted" && deps.runtime?.describe().capabilities.scripted) ||
    (!credential && deployment.provider === provider && deployment.hostCredentials);
  // Match Pi's OpenRouter fallback only when no explicit key overrides it.
  const runtimeKey =
    material.apiKey === undefined && (provider === "openrouter" || provider === "scripted")
      ? process.env.OPENROUTER_API_KEY
      : undefined;
  if (!material.apiKey?.trim() && !runtimeKey?.trim() && !keyless) {
    throw new UnavailableModelForAuthError(MISSING_MODEL_RUN_ERROR);
  }
  const apiKey = material.apiKey ?? runtimeKey;
  if (apiKey) args[6]?.([apiKey]);
  const callObserver =
    !credential && billingEnabled
      ? await hostedModelCreditObserver(deps.prisma, scope, deps.analytics)
      : undefined;
  const fundingOfferingId =
    creditOfferingId ??
    (!operatorFunded && !credential
      ? approvedModelCreditOffering(provider, args[5])?.id
      : undefined);
  if (callObserver || fundingOfferingId) material.billing = modelBilling({ credits: true });
  material.billing ??= modelBilling({});
  return {
    ...material,
    apiKey,
    redact: [...new Set([...material.redact, ...(apiKey ? [apiKey] : [])])],
    callObserver,
    connectionId: fundingOfferingId ? `credits:${fundingOfferingId}` : credential?.id,
  };
}

export async function resolveOrganizationModelKey(
  deps: Pick<ExecutorDeps, "prisma" | "secretStore" | "mcpAllowPrivateEndpoint">,
  scope: { userId: string; spaceId: string },
  connectionId: string,
  provider: string,
  modelId: string,
  registerSecrets?: (values: string[]) => void,
): Promise<
  Awaited<ReturnType<typeof resolveModelKeyMaterial>> & {
    connectionId: string;
    callObserver?: undefined;
  }
> {
  if (!modelProviderAllowed(modelProviderAllowlist(), provider))
    throw new UnavailableModelForAuthError(MODEL_PROVIDER_NOT_ALLOWED_ERROR);
  const row = await selectedOrganizationModelConnection(
    deps.prisma,
    scope,
    connectionId,
    provider,
    modelId,
  );
  if (!row)
    throw new UnavailableModelForAuthError(
      "Choose an available organization model or switch to your saved model.",
    );
  const plaintext = await readModelCredential(
    deps.secretStore,
    row.ciphertext,
    row.secretId,
    "run",
  );
  const secret = parseModelSecret(plaintext);
  const redact = secretValuesToRedact(secret);
  registerSecrets?.(redact);
  if (secret.kind === "oauth" || secret.kind === "cli")
    throw new UnavailableModelForAuthError("The organization model requires an API key.");
  const authError = validateModelAuthAvailability(provider, modelId, plaintext);
  if (authError) throw new UnavailableModelForAuthError(authError);
  const apiKey = secret.kind === "api_key" ? secret.key : secret.apiKey;
  if (!apiKey?.trim()) throw new UnavailableModelForAuthError(MISSING_MODEL_RUN_ERROR);
  return {
    ...storedModelRunFields(deps, secret, provider, modelId, {
      defaultModel: modelId,
      supportsImages: row.supportsImages,
    }),
    apiKey,
    billing: "organization",
    redact,
    connectionId,
  };
}

function storedModelRunFields(
  deps: Pick<ExecutorDeps, "mcpAllowPrivateEndpoint">,
  secret: StoredModelSecret,
  provider: string,
  modelId: string,
  credential: NonNullable<Parameters<typeof connectionModelSettings>[3]>,
) {
  const endpoint = secret.kind === "openai_compatible" ? secret : undefined;
  const apiKeySecret = secret.kind === "api_key" ? secret : undefined;
  const baseUrl = endpoint?.baseUrl;
  const allowPrivateEndpoint = baseUrl ? deps.mcpAllowPrivateEndpoint === true : undefined;
  if (baseUrl) {
    try {
      // The public gate stays with the request-time fetch guard.
      assertAllowedOpenAiCompatibleUrl(baseUrl, {
        allowPublic: true,
        allowPrivate: allowPrivateEndpoint,
      });
    } catch (error) {
      throw new UnavailableModelForAuthError((error as Error).message);
    }
  }
  const settings = connectionModelSettings(secret, provider, modelId, credential);
  cloudflareProviderEnv({
    provider,
    accountId: apiKeySecret?.accountId,
    gatewayId: apiKeySecret?.gatewayId,
  });
  return {
    baseUrl,
    headers: endpoint?.headers,
    apiProtocol: settings.apiProtocol,
    allowPrivateEndpoint,
    accountId: apiKeySecret?.accountId,
    gatewayId: apiKeySecret?.gatewayId,
    projectId: apiKeySecret?.projectId,
    region: apiKeySecret?.region,
    zeroDataRetention: apiKeySecret?.zeroDataRetention,
    cacheCapabilities: secret.kind !== "oauth" ? secret.cacheCapabilities : undefined,
    acceptsImages: settings.images,
    maxImagesPerPrompt: settings.maxImagesPerPrompt,
    contextWindow: settings.contextWindow,
    maxTokens: settings.maxTokens,
    reasoning: settings.reasoning,
    thinkingLevels: endpoint?.listedModels?.[modelId]?.thinkingLevels,
    thinkingLevel: settings.thinkingLevel,
  };
}

async function resolveModelKeyMaterial(
  deps: ExecutorDeps,
  userId: string,
  spaceId: string,
  credential: {
    id: string;
    secretId: string;
    provider: string;
    defaultModel?: string | null;
    thinkingLevel?: string | null;
    supportsImages?: boolean;
  } | null,
  provider: string,
  modelId: string,
  registerSecrets?: (values: string[]) => void,
  {
    requireStoredSecret = false,
    fixedPersonalConnection = false,
    operatorFunded = false,
    adminSettings,
  }: {
    requireStoredSecret?: boolean;
    creditOfferingId?: string;
    connectionId?: string;
    fixedPersonalConnection?: boolean;
    operatorFunded?: boolean;
    /** The same settings snapshot used to choose the deployment fallback. */
    adminSettings?: SavedDeploymentModel | null;
  } = {},
): Promise<{
  apiKey?: string;
  accountId?: string;
  gatewayId?: string;
  projectId?: string;
  region?: string;
  zeroDataRetention?: boolean;
  cyberAccessProgram?: AgentRunRequest["model"]["cyberAccessProgram"];
  baseUrl?: string;
  apiProtocol?: AgentRunRequest["model"]["apiProtocol"];
  headers?: Record<string, string>;
  allowPrivateEndpoint?: boolean;
  cacheCapabilities?: AgentRunRequest["model"]["cacheCapabilities"];
  contextWindow?: number;
  cost?: AgentRunRequest["model"]["cost"];
  reasoning?: boolean;
  thinkingLevels?: AgentRunRequest["model"]["thinkingLevels"];
  /** The level for runs that pick none: the model's own, else its connection's for that model. */
  thinkingLevel?: string | null;
  maxTokens?: number;
  acceptsImages?: boolean;
  maxImagesPerPrompt?: number;
  oauth?: AgentModelOAuthCredential;
  persistOAuth?: (credential: AgentModelOAuthCredential) => Promise<void>;
  refreshOAuth?: NonNullable<NonNullable<AgentRunRequest["model"]["oauth"]>["refresh"]>;
  retireOAuth?: (
    reason: ModelCredentialRetireReason,
    detail?: string,
    failed?: ModelCredentialFailedState,
  ) => Promise<boolean | undefined>;
  /** The key is the user's own stored connection, not the deployment's. */
  ownCredential?: true;
  /** The connection runs through a personal local CLI rather than an API key or OAuth token. */
  cliConnection?: true;
  cliProfile?: AgentRunRequest["model"]["cliProfile"];
  billing?: ModelBilling;
  redact: string[];
}> {
  if (credential) {
    if (canonicalPiProviderId(credential.provider) !== canonicalPiProviderId(provider))
      throw new UnavailableModelForAuthError("Model connection does not match provider");
    if (!modelProviderAllowed(modelProviderAllowlist(), credential.provider))
      throw new UnavailableModelForAuthError(MODEL_PROVIDER_NOT_ALLOWED_ERROR);
    if (credential.secretId === revokedCliSecretId(credential.id))
      throw new RetiredModelCredentialError("Connect that model provider again.");
    return withModelCredentialLock(credential.secretId, async () => {
      const row = await deps.prisma.secret.findFirst({
        where: { id: credential.secretId, userId, spaceId: null },
      });
      if (!row) {
        if (fixedPersonalConnection)
          throw new RetiredModelCredentialError("Connect that model provider again.");
        if (modelCreditOfferings() || (await modelCreditBillingEnabled(deps)))
          throw new ModelConnectionGoneError("Connect that model provider again.");
        if (requireStoredSecret)
          throw new ModelConnectionGoneError("Backup model credential is no longer available");
        if (credential.provider === OPENAI_COMPATIBLE_PROVIDER_ID) {
          throw new UnavailableModelForAuthError(UNKNOWN_PROVIDER_MODEL);
        }
        cloudflareProviderEnv({ provider });
        return { apiKey: operatorModelKey(deps, provider), redact: [] };
      }
      const plaintext = await readModelCredential(deps.secretStore, row.ciphertext, row.id, "run");
      registerSecrets?.(secretValuesToRedact(parseModelSecret(plaintext)));
      const retire = retireToReconnectMarker(
        deps.prisma,
        deps.secretStore,
        { userId, spaceId },
        credential,
      );
      const resolveAuth = () =>
        resolveStoredModelAuth(
          deps.prisma,
          deps.secretStore,
          { userId, spaceId },
          credential,
          plaintext,
          credential.provider,
        );
      let resolved: Awaited<ReturnType<typeof resolveAuth>> | undefined;
      let liveCodex: Awaited<ReturnType<typeof codexLiveModel>> | undefined;
      const authError = validateModelAuthAvailability(provider, modelId, plaintext);
      if (authError) {
        // A statically excluded Codex model may still run when the backend's
        // per-account catalog lists it for this credential. The catalog path
        // never refreshes or writes credentials, so resolve inside this lock
        // first — rotating a stale token the way any run would — then ask.
        if (deps.codexCatalog && parseModelSecret(plaintext).kind === "oauth") {
          resolved = await resolveAuth();
          liveCodex = await codexLiveModel(deps.codexCatalog, userId, resolved.secret, modelId, {
            waitMs: CODEX_LIVE_RUN_WAIT_MS,
          });
        }
        if (!liveCodex) throw new UnavailableModelForAuthError(authError);
      }
      resolved ??= await resolveAuth();
      if (
        !liveCodex &&
        deps.codexCatalog &&
        provider === CHATGPT_OAUTH_PROVIDER &&
        resolved.secret.kind === "oauth"
      ) {
        liveCodex = await codexLiveModel(deps.codexCatalog, userId, resolved.secret, modelId, {
          // Wait for a cold account catalog only when Daybreak is enabled on the connection;
          // standard turns stay non-blocking and warm a cold cache in the background.
          waitMs: resolved.secret.daybreak === true ? CODEX_LIVE_RUN_WAIT_MS : 0,
        });
      }
      assertCompatibleModelEnabled(credential, resolved.secret, modelId);
      const oauth = resolved.secret.kind === "oauth" ? resolved.secret.credential : undefined;
      const cyberAccessProgram =
        provider === CHATGPT_OAUTH_PROVIDER && resolved.secret.kind === "oauth"
          ? resolveCodexCyberAccessProgram(
              liveCodex?.cyberAccessPrograms,
              resolved.secret.daybreak === true,
            )
          : undefined;
      const fields = storedModelRunFields(deps, resolved.secret, provider, modelId, credential);
      // The live catalog can describe models absent from the bundled catalog.
      return {
        ...fields,
        apiKey: resolved.apiKey,
        cyberAccessProgram,
        contextWindow: fields.contextWindow ?? liveCodex?.contextWindow,
        reasoning: liveCodex?.reasoningEfforts.length ? true : fields.reasoning,
        thinkingLevel: savedThinkingLevel(
          fields.thinkingLevel,
          { modelId: credential.defaultModel, thinkingLevel: credential.thinkingLevel },
          modelId,
        ),
        acceptsImages: liveCodex?.supportsImages ?? fields.acceptsImages,
        oauth,
        persistOAuth: oauth
          ? persistRefreshedModelCredential(
              deps.prisma,
              deps.secretStore,
              { userId, spaceId },
              credential.secretId,
            )
          : undefined,
        refreshOAuth: oauth
          ? refreshStoredModelCredential(
              deps.prisma,
              deps.secretStore,
              { userId, spaceId },
              credential,
              credential.provider,
            )
          : undefined,
        retireOAuth: retire,
        ownCredential: true,
        ...(resolved.secret.kind === "cli" ? { cliConnection: true as const } : {}),
        ...(resolved.secret.kind === "cli" && resolved.secret.profileId
          ? {
              cliProfile: {
                ownerId: userId,
                profileId: resolved.secret.profileId,
                catalogVersion: hash("sha256", row.ciphertext),
                secretId: credential.secretId,
              },
            }
          : {}),
        billing: modelBilling({ secret: resolved.secret }),
        redact: [...secretValuesToRedact(resolved.secret), resolved.apiKey].filter(
          (value): value is string => Boolean(value),
        ),
      };
    });
  }
  if (requireStoredSecret)
    throw new ModelConnectionGoneError("Backup model credential is no longer available");
  if (modelCreditOfferings() && !operatorFunded) {
    if (!(await modelCreditBillingEnabled(deps)))
      throw new UnavailableModelForAuthError(MISSING_MODEL_RUN_ERROR);
    // Credits a member chose follow the allowlist like their own connections do.
    if (!modelProviderAllowed(modelProviderAllowlist(), provider))
      throw new UnavailableModelForAuthError(MODEL_PROVIDER_NOT_ALLOWED_ERROR);
    const material = await approvedModelCreditMaterial(
      deps.prisma,
      deps.secretStore,
      provider,
      modelId,
    );
    registerSecrets?.(material!.redact);
    return material!;
  }
  cloudflareProviderEnv({ provider });
  const admin = !operatorFunded && matchingAdminDeploymentModel(adminSettings, provider, modelId);
  if (admin && !(await modelCreditBillingEnabled(deps))) {
    const connection = await loadAdminDeploymentConnection(deps.secretStore, admin.cipher);
    return {
      ...connection,
      allowPrivateEndpoint: connection.baseUrl ? deps.mcpAllowPrivateEndpoint === true : undefined,
      redact: [],
    };
  }
  return { apiKey: operatorModelKey(deps, provider), redact: [] };
}

/**
 * Translate resolved credentials and capabilities consistently for every run path. A run that
 * chose no thinking level runs at the model's own, else its connection's for that model.
 */
export function resolvedModelRunFields(
  resolved: Awaited<ReturnType<typeof resolveModelKey>>,
  thinkingLevel?: string | null,
): Omit<AgentRunRequest["model"], "provider" | "id"> {
  return {
    connectionId: resolved.connectionId,
    ...(resolved.cliProfile ? { cliProfile: resolved.cliProfile } : {}),
    billing: resolved.billing,
    apiKey: resolved.oauth ? undefined : resolved.apiKey,
    callObserver: resolved.callObserver,
    ...(resolved.accountId ? { accountId: resolved.accountId } : {}),
    ...(resolved.gatewayId ? { gatewayId: resolved.gatewayId } : {}),
    ...(resolved.projectId ? { projectId: resolved.projectId } : {}),
    ...(resolved.region ? { region: resolved.region } : {}),
    ...(resolved.zeroDataRetention ? { zeroDataRetention: true } : {}),
    ...(resolved.cyberAccessProgram ? { cyberAccessProgram: resolved.cyberAccessProgram } : {}),
    baseUrl: resolved.baseUrl,
    apiProtocol: resolved.apiProtocol,
    headers: resolved.headers,
    allowPrivateEndpoint: resolved.allowPrivateEndpoint,
    cacheCapabilities: resolved.cacheCapabilities,
    contextWindow: resolved.contextWindow,
    ...(resolved.cost ? { cost: resolved.cost } : {}),
    reasoning: resolved.reasoning,
    thinkingLevels: resolved.thinkingLevels,
    maxTokens: resolved.maxTokens,
    acceptsImages: resolved.acceptsImages,
    maxImagesPerPrompt: resolved.maxImagesPerPrompt,
    thinkingLevel: (thinkingLevel ??
      resolved.thinkingLevel ??
      null) as AgentRunRequest["model"]["thinkingLevel"],
    oauth: resolved.oauth
      ? {
          credential: resolved.oauth,
          persist: resolved.persistOAuth,
          refresh: resolved.refreshOAuth,
          retire: resolved.retireOAuth,
        }
      : undefined,
  };
}

class ProviderNotConnectedError extends ClientError {
  constructor() {
    super("BAD_REQUEST", PINNED_PROVIDER_NOT_CONNECTED);
  }
}

type RunModelScope = {
  userId: string;
  spaceId: string;
  botId?: string;
  summaryOf?: { runId: string; threadId: string };
};

/**
 * A role row's model on its own connection, or on the deployment's for its funded provider.
 * The connection is returned with the key so a run can record which one served it.
 */
export async function resolveConnectedModelKey(
  deps: ExecutorDeps,
  scope: RunModelScope,
  provider: string,
  modelId: string,
  registerSecrets?: (values: string[]) => void,
  requireStoredSecret = false,
  credentialId?: string,
) {
  // Before validation, which can probe a stored connection's live catalog: a refused
  // provider is not contacted, and its refusal is not replaced by a failed probe.
  if (!modelProviderAllowed(modelProviderAllowlist(), provider)) {
    throw new UnavailableModelForAuthError(MODEL_PROVIDER_NOT_ALLOWED_ERROR);
  }
  if (credentialId?.startsWith(ORGANIZATION_MODEL_CONNECTION_PREFIX))
    return {
      credential: null,
      resolved: await resolveOrganizationModelKey(
        deps,
        scope,
        credentialId,
        provider,
        modelId,
        registerSecrets,
      ),
    };
  const billingEnabled = await modelCreditBillingEnabled(deps);
  // A pinned model alone cannot authorize credits. Reuse them only for the original
  // answer on this member's exact model, and recheck access before loading a key.
  const creditSummary =
    billingEnabled &&
    !credentialId &&
    scope.botId &&
    scope.summaryOf &&
    (
      await deps.prisma.usageRecord.findFirst({
        where: {
          userId: scope.userId,
          spaceId: scope.spaceId,
          botId: scope.botId,
          runId: scope.summaryOf.runId,
          provider,
          model: modelId,
          operationKind: "answer",
          fundingSource: "customer",
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { billing: true },
      })
    )?.billing === "credits";
  const creditOfferingId = creditSummary
    ? approvedModelCreditOffering(provider, modelId)?.id
    : creditOfferingFromConnectionId(credentialId);
  if (creditOfferingId || creditSummary) {
    if (!creditOfferingId) {
      const deployment = resolveDeploymentModel();
      if (
        modelCreditOfferings() ||
        provider !== deployment.provider ||
        (modelId !== deployment.model &&
          !(
            isCatalogModelChoice(provider, modelId) &&
            creditsCanPriceModel({ provider, id: modelId })
          )) ||
        !(await hasHostedModelCredits(deps.prisma, scope, provider, true))
      )
        throw new UnavailableModelForAuthError("Selected credit offering is unavailable");
    }
    const resolved = await resolveModelKey(
      deps,
      scope.userId,
      scope.spaceId,
      null,
      provider,
      modelId,
      registerSecrets,
      { creditOfferingId },
    );
    return { credential: null, resolved };
  }
  const hostedProvider =
    billingEnabled && !scope.summaryOf ? resolveDeploymentModel().provider : undefined;
  const validationError = await validateConnectedModelChoice(
    deps.prisma,
    deps.secretStore,
    scope,
    provider,
    modelId,
    { hostedProvider, credentialId, codexCatalog: deps.codexCatalog },
  );
  if (
    validationError === PINNED_PROVIDER_NOT_CONNECTED &&
    !credentialId &&
    !billingEnabled &&
    !scope.summaryOf
  ) {
    const adminSettings = await deps.prisma.deploymentSettings.findUnique({
      where: { id: "default" },
    });
    if (matchingAdminDeploymentModel(adminSettings, provider, modelId)) {
      const resolved = await resolveModelKey(
        deps,
        scope.userId,
        scope.spaceId,
        null,
        provider,
        modelId,
        registerSecrets,
        { adminSettings },
      );
      return { credential: null, resolved };
    }
  }
  if (validationError === PINNED_PROVIDER_NOT_CONNECTED) throw new ProviderNotConnectedError();
  if (validationError) throw new Error(validationError);
  const credential = await findConnectedModelCredential(
    deps.prisma,
    deps.secretStore,
    scope,
    provider,
    modelId,
    { credentialId },
  );
  if ((credentialId || scope.summaryOf) && !credential) throw new ProviderNotConnectedError();
  if (!credential && provider !== hostedProvider && !approvedModelCreditOffering(provider, modelId))
    throw new ProviderNotConnectedError();
  const resolved = await resolveModelKey(
    deps,
    scope.userId,
    scope.spaceId,
    credential,
    provider,
    modelId,
    registerSecrets,
    { requireStoredSecret: requireStoredSecret && Boolean(credentialId || credential) },
  );
  return { credential, resolved };
}

export async function resolveConnectedRunModel(
  deps: ExecutorDeps,
  scope: RunModelScope,
  provider: string,
  modelId: string,
  registerSecrets?: (values: string[]) => void,
  requireStoredSecret = false,
  /** A fallback's own effort from its role list. */
  thinkingLevel?: string | null,
  /** The connection a role row is pinned to. */
  credentialId?: string,
): Promise<AgentRunRequest["model"]> {
  const { resolved } = await resolveConnectedModelKey(
    deps,
    scope,
    provider,
    modelId,
    registerSecrets,
    requireStoredSecret,
    credentialId,
  );
  return {
    provider,
    id: modelId,
    ...(credentialId ? { connectionId: credentialId } : {}),
    ...resolvedModelRunFields(resolved, thinkingLevel),
  };
}

export async function resolveRunModel(
  deps: ExecutorDeps,
  scope: RunModelScope,
): Promise<AgentRunRequest["model"]> {
  const locked = (await readSpacePolicy(deps.prisma, scope.spaceId)).model;
  let disconnectedPin: ProviderNotConnectedError | undefined;
  if (scope.summaryOf) {
    const { userId, spaceId, botId } = scope;
    if (!botId) throw new Error(MISSING_MODEL_RUN_ERROR);
    const source = await deps.prisma.run.findFirst({
      where: {
        userId,
        spaceId,
        botId,
        threadId: scope.summaryOf.threadId,
        id: scope.summaryOf.runId,
        status: "completed",
      },
      select: {
        modelPinned: true,
        modelProvider: true,
        modelId: true,
        thinkingLevel: true,
        trigger: true,
        clientNonce: true,
      },
    });
    if (!source) throw new Error(MISSING_MODEL_RUN_ERROR);
    // A pinned event can run on a regular model even when the bot's login is personal.
    // Resolve the pin strictly in the requester's account. Space policy still takes precedence.
    if (!locked && source.modelPinned) {
      if (!source.modelProvider || !source.modelId) throw new Error(MISSING_MODEL_RUN_ERROR);
      try {
        return await resolveConnectedRunModel(
          deps,
          scope,
          source.modelProvider,
          source.modelId,
          undefined,
          true,
          source.thinkingLevel,
        );
      } catch (error) {
        if (
          !(error instanceof ProviderNotConnectedError) ||
          source.trigger !== "routine" ||
          !scheduledRunNonce(source.clientNonce) ||
          agentCli(source.modelProvider)
        )
          throw error;
        disconnectedPin = error;
      }
    }
  }
  // The bot's model is shared config; the credential that runs it stays the run user's.
  const saved = scope.botId
    ? await deps.prisma.bot.findFirst({
        where: { id: scope.botId, spaceId: scope.spaceId },
        select: {
          modelProvider: true,
          modelId: true,
          modelCredentialId: true,
          thinkingLevel: true,
        },
      })
    : null;
  if (disconnectedPin) {
    // A scheduled pin can outlive its connection. Only the bot's explicit model on
    // the requester's named key can replace it, never a subscription or a default.
    if (
      !saved?.modelProvider ||
      !saved.modelId ||
      !saved.modelCredentialId ||
      agentCli(saved.modelProvider) ||
      saved.modelCredentialId.startsWith(ORGANIZATION_MODEL_CONNECTION_PREFIX) ||
      creditOfferingFromConnectionId(saved.modelCredentialId)
    )
      throw disconnectedPin;
    const model = await resolveConnectedRunModel(
      deps,
      scope,
      saved.modelProvider,
      saved.modelId,
      undefined,
      true,
      saved.thinkingLevel,
      saved.modelCredentialId,
    );
    if (model.billing !== "api_key" && model.billing !== "custom_endpoint") throw disconnectedPin;
    return model;
  }
  const override = locked
    ? {
        modelProvider: locked.provider,
        modelId: locked.modelId,
        modelCredentialId: null,
        thinkingLevel:
          !saved?.modelProvider ||
          (saved.modelProvider === locked.provider && saved.modelId === locked.modelId)
            ? (saved?.thinkingLevel ?? null)
            : null,
      }
    : saved;
  const hasOverride = Boolean(override?.modelProvider && override.modelId);
  const [overrideCredential, main, settings] = await Promise.all([
    hasOverride
      ? findConnectedModelCredential(
          deps.prisma,
          deps.secretStore,
          scope,
          override!.modelProvider!,
          override!.modelId,
          { preferredCredentialId: override!.modelCredentialId },
        )
      : Promise.resolve(null),
    resolveMemberMainModel(deps, scope),
    deps.prisma.deploymentSettings.findUnique({
      where: { id: "default" },
    }),
  ]);
  const selected = requireConfiguredModel({
    override,
    overrideCredential,
    main,
    hostedProvider: (await modelCreditBillingEnabled(deps))
      ? resolveDeploymentModel().provider
      : undefined,
    defaults: {
      settings,
      deployment: deps.deploymentModelConfigured ? resolveDeploymentModel() : null,
      unspentCreditGrant:
        (await modelCreditBillingEnabled(deps)) &&
        (await memberHoldsUnspentCreditGrant(deps.prisma, scope)),
    },
  });
  const { credential, thinkingLevel } = selected;
  let { provider, id } = selected;
  if (!provider || !id) {
    const runtimeFallback = runtimeFallbackModel(deps.runtime);
    provider ??= runtimeFallback?.provider;
    id ??= runtimeFallback?.id ?? null;
  }
  if (!provider || !id) throw new Error(MISSING_MODEL_RUN_ERROR);
  // Under a lock, work the locked model can't run fails rather than reaching another provider.
  if (locked && (provider !== locked.provider || id !== locked.modelId))
    throw new Error(MISSING_MODEL_RUN_ERROR);
  // The key is resolved for the provider that won above, not before it is known.
  const resolved = await resolveModelKey(
    deps,
    scope.userId,
    scope.spaceId,
    credential,
    provider,
    id,
    undefined,
    {
      adminSettings: settings,
      connectionId: selected.connectionId,
      fixedPersonalConnection: selected.fixedPersonalConnection,
      creditOfferingId: creditOfferingFromConnectionId(selected.connectionId),
      requireStoredSecret: Boolean(
        selected.connectionId && !creditOfferingFromConnectionId(selected.connectionId),
      ),
    },
  );
  return {
    provider,
    id,
    ...resolvedModelRunFields(resolved, thinkingLevel),
  };
}
