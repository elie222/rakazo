import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type {
  ModelConnectInput,
  ModelCredential,
  ModelSettings,
  ThinkingLevel,
} from "@rakazo/contracts";
import {
  assertHeaderSafeApiKey,
  OPENAI_COMPATIBLE_PROVIDER_ID as CONTRACT_OPENAI_COMPAT,
  canonicalPiProviderId,
  distinctModelLabels,
  MAX_ENABLED_MODEL_IDS,
  modelOutputLeavesInputRoom,
} from "@rakazo/contracts";
import { CHATGPT_OAUTH_PROVIDER } from "../runtime/pi/models/pi-oauth.js";
import {
  compatibleMessagesModel,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  openAiCompatibleModel,
  openAiCompatibleVisionModelIds,
  prepareOpenAiCompatibleConnect,
} from "../runtime/pi/models/pi-openai-compatible-provider.js";
import {
  cloudflareModelConfigMessage,
  cloudflareModelRouting,
  isCloudflareModelProvider,
} from "./endpoints/cloudflare-ai-gateway.js";
import { dataRetentionForConnect } from "./endpoints/data-retention.js";
import { daybreakForConnect } from "./endpoints/daybreak.js";
import { vertexRoutingForConnect } from "./endpoints/google-vertex-routing.js";
import type { ListedModelDetails } from "./endpoints/listed-model-details.js";
import {
  compatibleEndpointPreset,
  normalizeOpenAiCompatibleBaseUrl,
} from "./endpoints/openai-compatible-url.js";
import type { ModelDisplay } from "./model-display.js";
import { modelProviderDefinition } from "./model-provider-registry.js";
import type { StoredModelSecret } from "./model-secret.js";
import { parseModelSecret, serializeModelSecret } from "./model-secret.js";
import { enabledOpenAiCompatibleModelIds } from "./model-selection.js";
import { connectionModelSettings } from "./model-settings.js";
import {
  catalogKnowsModel,
  modelIdSupportsImages,
  updateModelImageCapabilities,
} from "./model-vision.js";

export type BuildModelConnectOptions = {
  /** Skip writing visionModelIds when prior plaintext was unavailable during key replacement. */
  omitVisionModelIds?: boolean;
  /** Private and loopback endpoints require explicit operator configuration. */
  allowPrivateEndpoint?: boolean;
  /** What the server's model list says now; left out to keep what it said before. */
  listedModels?: Record<string, ListedModelDetails>;
  /** Thinking levels each CLI model offers now; left out to keep what was probed before. */
  cliModelThinkingLevels?: Record<string, ThinkingLevel[]>;
};

/** Reuse saved probe headers only for the endpoint they were saved for. */
export function storedOpenAiCompatibleProbeHeaders(
  baseUrl: string,
  storedPlaintext?: string,
): Record<string, string> | undefined {
  const previous = tryParseModelSecret(storedPlaintext);
  return previous?.kind === "openai_compatible" &&
    previous.baseUrl === normalizeOpenAiCompatibleBaseUrl(baseUrl)
    ? previous.headers
    : undefined;
}

/** Reuse a saved probe key only for the endpoint it was saved for. */
export function storedOpenAiCompatibleProbeKey(
  baseUrl: string,
  storedPlaintext?: string,
): string | undefined {
  const previous = tryParseModelSecret(storedPlaintext);
  if (
    previous?.kind !== "openai_compatible" ||
    !previous.apiKey?.trim() ||
    previous.baseUrl !== normalizeOpenAiCompatibleBaseUrl(baseUrl)
  ) {
    return undefined;
  }
  return previous.apiKey;
}

export function buildModelConnectPlaintext(
  input: ModelConnectInput,
  previousPlaintext?: string,
  options?: BuildModelConnectOptions,
): string {
  const previous = tryParseModelSecret(previousPlaintext);
  const inherited = previous?.kind === "api_key" ? previous : undefined;
  const cacheCapabilities = input.cacheCapabilities ?? inherited?.cacheCapabilities;
  const contextWindow = input.contextWindow ?? inherited?.contextWindow;
  const limits = {
    ...(cacheCapabilities !== undefined ? { cacheCapabilities } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  };
  const retention = dataRetentionForConnect(input, inherited?.zeroDataRetention);
  const zdr = retention ? { zeroDataRetention: retention } : {};
  const daybreakFlag = daybreakForConnect(
    input,
    previous?.kind === "oauth" ? previous.daybreak : undefined,
  );
  const daybreak = daybreakFlag ? { daybreak: daybreakFlag } : {};
  if (input.provider === OPENAI_COMPATIBLE_PROVIDER_ID) {
    const policy = { allowPrivate: options?.allowPrivateEndpoint };
    const prepared = prepareOpenAiCompatibleConnect(input, policy);
    assertHeaderSafeApiKey(prepared.apiKey);
    const sameEndpoint =
      previous?.kind === "openai_compatible" && previous.baseUrl === prepared.baseUrl;
    const compatiblePrevious = sameEndpoint ? previous : undefined;
    if (input.apiKey === undefined && sameEndpoint) {
      // Revalidate the inherited key too: public endpoints must still use HTTPS.
      prepared.apiKey = prepareOpenAiCompatibleConnect(
        { ...input, apiKey: previous.apiKey },
        policy,
      ).apiKey;
    }
    const headers = input.headers ?? compatiblePrevious?.headers;
    prepareOpenAiCompatibleConnect({ ...input, apiKey: prepared.apiKey, headers }, policy);
    const previousVisionModelIds = sameEndpoint ? previous.visionModelIds : undefined;
    const maxImagesPerPrompt =
      input.maxImagesPerPrompt === null
        ? undefined
        : (input.maxImagesPerPrompt ?? (sameEndpoint ? previous.maxImagesPerPrompt : undefined));
    const maxTokens = connectMaxTokens(
      input.maxTokens,
      sameEndpoint ? previous.maxTokens : undefined,
    );
    const contextWindow =
      input.contextWindow !== undefined
        ? input.contextWindow
        : sameEndpoint
          ? previous.contextWindow
          : undefined;
    if (!modelOutputLeavesInputRoom(maxTokens, contextWindow)) {
      throw new Error("Maximum output tokens must leave room for input");
    }
    const visionModelIds = updateModelImageCapabilities(
      previousVisionModelIds,
      prepared.modelId,
      input.supportsImages,
    );
    const includeVisionModelIds =
      !options?.omitVisionModelIds &&
      (input.supportsImages !== undefined || previousVisionModelIds !== undefined);
    const enabledModelIds = enabledOpenAiCompatibleModelIds(
      {
        kind: "openai_compatible",
        baseUrl: prepared.baseUrl,
        enabledModelIds: input.enabledModelIds ?? compatiblePrevious?.enabledModelIds,
      },
      prepared.modelId,
    );
    const reasoning = input.reasoning ?? compatiblePrevious?.reasoning;
    const compatibleCacheCapabilities =
      input.cacheCapabilities ?? compatiblePrevious?.cacheCapabilities;
    const responseTimeoutMinutes = compatiblePrevious?.responseTimeoutMinutes;
    const secret: StoredModelSecret = {
      kind: "openai_compatible",
      baseUrl: prepared.baseUrl,
      ...(input.apiProtocol !== undefined || compatiblePrevious?.apiProtocol !== undefined
        ? { apiProtocol: input.apiProtocol ?? compatiblePrevious?.apiProtocol }
        : {}),
      ...(headers !== undefined ? { headers } : {}),
      ...(compatibleCacheCapabilities !== undefined
        ? { cacheCapabilities: compatibleCacheCapabilities }
        : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(responseTimeoutMinutes !== undefined ? { responseTimeoutMinutes } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(prepared.apiKey ? { apiKey: prepared.apiKey } : {}),
      ...(includeVisionModelIds ? { visionModelIds } : {}),
      // The default is always implicit in the effective list. At the input limit,
      // keep the explicit selections rather than growing storage by one on every
      // save from a different space.
      enabledModelIds:
        enabledModelIds.length > MAX_ENABLED_MODEL_IDS
          ? enabledModelIds.filter((id) => id !== prepared.modelId)
          : enabledModelIds,
      ...(maxImagesPerPrompt !== undefined ? { maxImagesPerPrompt } : {}),
      ...listedEnabledModels(
        options?.listedModels,
        compatiblePrevious?.listedModels,
        enabledModelIds,
        prepared.apiKey === compatiblePrevious?.apiKey &&
          JSON.stringify([...new Headers(headers)]) ===
            JSON.stringify([...new Headers(compatiblePrevious?.headers)]) &&
          (input.apiProtocol ?? compatiblePrevious?.apiProtocol ?? "chat-completions") ===
            (compatiblePrevious?.apiProtocol ?? "chat-completions"),
      ),
      // Settings follow the models the connection still serves.
      ...keptCompatibleModels(
        previous?.kind === "openai_compatible" ? previous.models : undefined,
        enabledModelIds,
        sameEndpoint,
      ),
    };
    return serializeModelSecret(secret);
  }
  if (input.cli === true) {
    if (input.apiKey?.trim()) {
      throw new Error("CLI connections use the CLI's own sign-in, not an API key.");
    }
    const cliPrevious = previous?.kind === "cli" ? previous : undefined;
    const maxTokens = connectMaxTokens(input.maxTokens, cliPrevious?.maxTokens);
    const cliContextWindow =
      input.contextWindow !== undefined ? input.contextWindow : cliPrevious?.contextWindow;
    if (!modelOutputLeavesInputRoom(maxTokens, cliContextWindow)) {
      throw new Error("Maximum output tokens must leave room for input");
    }
    const rawEnabled = input.enabledModelIds ?? cliPrevious?.enabledModelIds;
    const enabledModelIds = rawEnabled
      ? [
          ...new Set(
            [input.modelId, ...rawEnabled]
              .map((id) => id?.trim())
              .filter((id): id is string => Boolean(id)),
          ),
        ].slice(0, MAX_ENABLED_MODEL_IDS)
      : input.modelId?.trim()
        ? [input.modelId.trim()]
        : undefined;
    const cliLimits = {
      ...(input.cacheCapabilities !== undefined || cliPrevious?.cacheCapabilities !== undefined
        ? { cacheCapabilities: input.cacheCapabilities ?? cliPrevious?.cacheCapabilities }
        : {}),
      ...(cliContextWindow !== undefined ? { contextWindow: cliContextWindow } : {}),
    };
    const cliThinkingLevels =
      options?.cliModelThinkingLevels !== undefined
        ? Object.fromEntries(
            Object.entries({
              ...cliPrevious?.modelThinkingLevels,
              ...options.cliModelThinkingLevels,
            }).filter(([id]) => !enabledModelIds || enabledModelIds.includes(id)),
          )
        : cliPrevious?.modelThinkingLevels;
    return serializeModelSecret({
      kind: "cli",
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(cliPrevious?.responseTimeoutMinutes !== undefined
        ? { responseTimeoutMinutes: cliPrevious.responseTimeoutMinutes }
        : {}),
      ...(enabledModelIds !== undefined ? { enabledModelIds } : {}),
      ...(cliThinkingLevels && Object.keys(cliThinkingLevels).length > 0
        ? { modelThinkingLevels: cliThinkingLevels }
        : {}),
      ...cliLimits,
      ...(cliPrevious?.models ? { models: cliPrevious.models } : {}),
    });
  }
  const apiKey = input.apiKey?.trim();
  // The Codex transport authenticates with the OAuth JWT from ChatGPT sign-in,
  // which carries the chatgpt account id it requires. A plain API key can never
  // work there, so reject it instead of persisting a credential that only fails
  // at request time.
  if (input.provider === CHATGPT_OAUTH_PROVIDER && apiKey) {
    throw new Error(CHATGPT_SUBSCRIPTION_REQUIRED_MESSAGE);
  }
  const maxTokens = connectMaxTokens(input.maxTokens, previous?.maxTokens);
  if (!modelOutputLeavesInputRoom(maxTokens, contextWindow)) {
    throw new Error("Maximum output tokens must leave room for input");
  }
  const responseTimeoutMinutes = previous?.responseTimeoutMinutes;
  const routing =
    vertexRoutingForConnect(input, inherited) ?? cloudflareRoutingForConnect(input, previous);
  const models = previous?.models ? { models: previous.models } : {};
  if (apiKey) {
    if (apiKey.length < 8) throw new Error("API key must contain at least 8 characters");
    assertHeaderSafeApiKey(apiKey);
    return serializeModelSecret({
      kind: "api_key",
      key: apiKey,
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(responseTimeoutMinutes !== undefined ? { responseTimeoutMinutes } : {}),
      ...limits,
      ...routing,
      ...zdr,
      ...models,
    });
  }
  if (previous?.kind === "api_key" && previous.key.trim().length >= 8) {
    if (input.provider === CHATGPT_OAUTH_PROVIDER) {
      throw new Error(CHATGPT_SUBSCRIPTION_REQUIRED_MESSAGE);
    }
    return serializeModelSecret({
      kind: "api_key",
      key: previous.key,
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(responseTimeoutMinutes !== undefined ? { responseTimeoutMinutes } : {}),
      ...limits,
      ...routing,
      ...zdr,
      ...models,
    });
  }
  if (previous?.kind === "cli") {
    const limit = {
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(responseTimeoutMinutes !== undefined ? { responseTimeoutMinutes } : {}),
      ...(previous.enabledModelIds !== undefined
        ? { enabledModelIds: previous.enabledModelIds }
        : {}),
      ...(previous.modelThinkingLevels !== undefined
        ? { modelThinkingLevels: previous.modelThinkingLevels }
        : {}),
      ...limits,
      ...models,
    };
    return serializeModelSecret({ kind: "cli", ...limit });
  }
  if (previous?.kind === "oauth") {
    const limit = {
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(responseTimeoutMinutes !== undefined ? { responseTimeoutMinutes } : {}),
      ...daybreak,
      ...models,
    };
    return serializeModelSecret(
      previous.reconnectRequired
        ? { kind: "oauth", reconnectRequired: true, ...limit }
        : {
            kind: "oauth",
            credential: previous.credential,
            ...(previous.signInExpiresAt !== undefined
              ? { signInExpiresAt: previous.signInExpiresAt }
              : {}),
            ...limit,
          },
    );
  }
  if (input.provider === CHATGPT_OAUTH_PROVIDER) {
    throw new Error(CHATGPT_SUBSCRIPTION_REQUIRED_MESSAGE);
  }
  throw new Error("API key must contain at least 8 characters");
}

function keptCompatibleModels(
  models: Record<string, ModelSettings> | undefined,
  enabledModelIds: readonly string[],
  sameEndpoint: boolean,
): { models?: Record<string, ModelSettings> } {
  if (!models) return {};
  const kept = Object.fromEntries(
    Object.entries(models).flatMap(([id, model]) => {
      if (!enabledModelIds.includes(id)) return [];
      if (sameEndpoint || !model.apiProtocol) return [[id, model] as const];
      const { apiProtocol: _protocol, ...settings } = model;
      return Object.keys(settings).length ? [[id, settings] as const] : [];
    }),
  );
  return Object.keys(kept).length > 0 ? { models: kept } : {};
}

const CHATGPT_SUBSCRIPTION_REQUIRED_MESSAGE =
  "ChatGPT subscription sign-in is required for this provider.";

/** Inherited fields come from the previous secret; a corrupt one counts as absent. */
function tryParseModelSecret(plaintext?: string): StoredModelSecret | undefined {
  if (!plaintext) return undefined;
  try {
    return parseModelSecret(plaintext);
  } catch {
    return undefined;
  }
}

/**
 * Cloudflare routing is part of the saved key. Omitted fields keep
 * the previous connection's ids; a blank or unsafe value is rejected.
 */
function cloudflareRoutingForConnect(
  input: ModelConnectInput,
  previous: ReturnType<typeof tryParseModelSecret>,
): { accountId: string; gatewayId?: string } | undefined {
  if (!isCloudflareModelProvider(input.provider)) return undefined;
  const accountId =
    input.accountId !== undefined
      ? input.accountId
      : previous?.kind === "api_key"
        ? previous.accountId
        : undefined;
  const gatewayId =
    input.gatewayId !== undefined
      ? input.gatewayId
      : previous?.kind === "api_key"
        ? previous.gatewayId
        : undefined;
  const routing = cloudflareModelRouting({ provider: input.provider, accountId, gatewayId });
  if (!routing) throw new Error(cloudflareModelConfigMessage(input.provider));
  return routing;
}

/**
 * Whether the stored secret contains an API key. OAuth sign-in and a keyless
 * OpenAI-compatible server are connections without one. An unreadable secret
 * is not reported as a key — the client must not invent a stored-key state.
 */
function storedModelSecretHasApiKey(parsed: StoredModelSecret | ModelDisplay | undefined): boolean {
  if (!parsed) return false;
  if ("hasKey" in parsed) return parsed.hasKey;
  if (parsed.kind === "api_key") return parsed.key.trim().length > 0;
  if (parsed.kind === "openai_compatible") return Boolean(parsed.apiKey?.trim());
  return false;
}

/** `null` clears a saved limit. Omitting it keeps the previous connection's limit. */
function connectMaxTokens(
  input: number | null | undefined,
  previous: number | undefined,
): number | undefined {
  if (input === null) return undefined;
  if (input !== undefined) return input;
  return previous;
}

function listedEnabledModels(
  fresh: Record<string, ListedModelDetails> | undefined,
  previous: Record<string, ListedModelDetails> | undefined,
  enabledModelIds: readonly string[],
  sameAccess: boolean,
): { listedModels?: Record<string, ListedModelDetails> } {
  const kept = enabledModelIds.flatMap<readonly [string, ListedModelDetails]>((id) => {
    if (fresh && Object.hasOwn(fresh, id)) {
      const entry = fresh[id]!;
      return Object.keys(entry).length ? [[id, entry] as const] : [];
    }
    const prior = previous?.[id];
    if (!prior) return [];
    const { displayName, ...capabilities } = prior;
    if (fresh) return sameAccess && displayName ? [[id, { displayName }] as const] : [];
    return [[id, sameAccess ? prior : capabilities] as const];
  });
  return kept.length > 0 ? { listedModels: Object.fromEntries(kept) } : {};
}

/** What each compatible model runs with, for the apps to show where its own settings are empty. */
function compatibleModelDefaultsDto(
  secret: Extract<StoredModelSecret, { kind: "openai_compatible" }>,
  row: { provider: string; defaultModel?: string | null; supportsImages?: boolean },
): { modelDefaults?: Record<string, ModelSettings> } {
  const entries = enabledOpenAiCompatibleModelIds(secret, row.defaultModel)
    .filter((id) => !catalogKnowsModel(row.provider, id))
    .map((id) => [id, connectionModelSettings(secret, row.provider, id, row)] as const)
    .filter(([, defaults]) => Object.keys(defaults).length > 0);
  return entries.length > 0 ? { modelDefaults: Object.fromEntries(entries) } : {};
}

function endpointName(baseUrl: string): { endpointName?: string } {
  const preset = compatibleEndpointPreset(baseUrl);
  return preset ? { endpointName: preset.name } : {};
}

/** The efforts an OpenAI-compatible model offers: its endpoint's, once it is set to think. */
export function compatibleModelThinkingLevels(
  secret: Extract<StoredModelSecret, { kind: "openai_compatible" }>,
  modelId: string,
  row?: { supportsImages?: boolean; defaultModel?: string | null },
): ThinkingLevel[] {
  const settings = connectionModelSettings(secret, CONTRACT_OPENAI_COMPAT, modelId, row);
  return getSupportedThinkingLevels(
    openAiCompatibleModel(
      modelId,
      secret.baseUrl,
      settings.reasoning,
      false,
      undefined,
      undefined,
      settings.apiProtocol,
      secret.listedModels?.[modelId]?.thinkingLevels,
    ),
  ) as ThinkingLevel[];
}

const DEFAULT_SIGN_IN_WARN_BEFORE_MS = 4 * 24 * 60 * 60 * 1000;

/**
 * ISO timestamp when an active subscription sign-in will end, returned only
 * inside its pre-expiry warning window. Uses the provider-reported end time
 * when saved, otherwise falls back to the provider's fixed lifetime from when
 * the secret was created.
 */
export function expiringModelSignInAt(
  provider: string,
  source: StoredModelSecret | ModelDisplay | undefined,
  secretCreatedAt?: Date,
  now = Date.now(),
): string | undefined {
  if (source?.kind !== "oauth" || source.reconnectRequired) return undefined;
  const signIn = modelProviderDefinition(provider)?.signIn;
  const expiresAtMs =
    source.signInExpiresAt ??
    (signIn?.lifetimeMs && secretCreatedAt
      ? secretCreatedAt.getTime() + signIn.lifetimeMs
      : undefined);
  if (expiresAtMs === undefined) return undefined;
  const warnBeforeMs = signIn?.warnBeforeMs ?? DEFAULT_SIGN_IN_WARN_BEFORE_MS;
  return expiresAtMs - now <= warnBeforeMs ? new Date(expiresAtMs).toISOString() : undefined;
}

export function modelCredentialDto(
  row: {
    id: string;
    provider: string;
    label: string;
    /** Whether this connection runs the member's main model. */
    isDefault?: boolean;
    defaultModel?: string | null;
    thinkingLevel?: string | null;
    supportsImages?: boolean;
    /** When the current secret row was created (the last sign-in time). */
    secretCreatedAt?: Date;
  },
  source?: string | StoredModelSecret | ModelDisplay,
  now?: number,
): ModelCredential {
  const parsed =
    typeof source === "string" ? (source ? parseModelSecret(source) : undefined) : source;
  const credential: ModelCredential = {
    id: row.id,
    provider: canonicalPiProviderId(row.provider),
    label: row.label,
    ...(modelProviderDefinition(row.provider)?.preserveModelOrder
      ? { preserveModelOrder: true }
      : {}),
    hasKey: storedModelSecretHasApiKey(parsed),
    isDefault: row.isDefault ?? false,
    ...(row.defaultModel ? { modelId: row.defaultModel } : {}),
    // Space-scoped effort stored beside the preference's modelId; the
    // openai-compatible secret may still contribute below when unset.
    ...(row.thinkingLevel ? { thinkingLevel: row.thinkingLevel as ThinkingLevel } : {}),
  };
  if (row.provider !== CONTRACT_OPENAI_COMPAT) {
    if (!parsed) return credential;
    const signInExpiresAt = expiringModelSignInAt(row.provider, parsed, row.secretCreatedAt, now);
    return {
      ...credential,
      authKind: parsed.kind,
      ...(parsed.kind === "oauth" && parsed.reconnectRequired ? { reconnectRequired: true } : {}),
      ...(signInExpiresAt ? { signInExpiresAt } : {}),
      ...(parsed.maxTokens !== undefined ? { maxTokens: parsed.maxTokens } : {}),
      ...(parsed.responseTimeoutMinutes !== undefined
        ? { responseTimeoutMinutes: parsed.responseTimeoutMinutes }
        : {}),
      ...(parsed.kind !== "oauth"
        ? {
            cacheCapabilities: parsed.cacheCapabilities,
            contextWindow: parsed.contextWindow,
          }
        : {}),
      ...(parsed.kind === "api_key" && parsed.accountId ? { accountId: parsed.accountId } : {}),
      ...(parsed.kind === "api_key" && parsed.gatewayId ? { gatewayId: parsed.gatewayId } : {}),
      ...(parsed.kind === "api_key" && parsed.projectId ? { projectId: parsed.projectId } : {}),
      ...(parsed.kind === "api_key" && parsed.region ? { region: parsed.region } : {}),
      ...(parsed.kind === "api_key" && parsed.zeroDataRetention ? { zeroDataRetention: true } : {}),
      ...(parsed.kind === "oauth" && parsed.daybreak ? { daybreak: true } : {}),
      ...(parsed.kind === "cli" && parsed.enabledModelIds !== undefined
        ? {
            enabledModelIds: [
              ...new Set(
                [row.defaultModel, ...parsed.enabledModelIds].filter((id): id is string =>
                  Boolean(id?.trim()),
                ),
              ),
            ],
          }
        : {}),
      ...(parsed.kind === "cli" && parsed.modelThinkingLevels
        ? { modelThinkingLevels: parsed.modelThinkingLevels }
        : {}),
      ...(parsed.models ? { modelSettings: parsed.models } : {}),
    };
  }
  const compatibleCredential = {
    ...credential,
    supportsImages: row.supportsImages ?? false,
  };
  if (!parsed) return compatibleCredential;
  if (parsed.kind !== "openai_compatible") {
    return { ...compatibleCredential, authKind: parsed.kind };
  }
  const operatorVisionModels = openAiCompatibleVisionModelIds();
  const enabled = enabledOpenAiCompatibleModelIds(parsed, row.defaultModel);
  const modelThinkingLevels = enabled.flatMap((id) => {
    const levels = parsed.listedModels?.[id]?.thinkingLevels;
    return levels?.length ? [[id, levels] as const] : [];
  });
  const messagesLevels = enabled.flatMap((id) => {
    const model = compatibleMessagesModel(id);
    return model?.thinkingLevelMap ? [[id, getSupportedThinkingLevels(model)] as const] : [];
  });
  const labels = enabled.flatMap((id) => {
    const name = parsed.listedModels?.[id]?.displayName;
    return name ? [[id, name] as const] : [];
  });
  const modelLabels = distinctModelLabels(enabled, Object.fromEntries(labels));
  const originals = labels.filter(([id, name]) => modelLabels[id] !== name);
  return {
    ...compatibleCredential,
    ...(labels.length ? { modelLabels } : {}),
    ...(originals.length ? { originalModelNames: Object.fromEntries(originals) } : {}),
    authKind: "openai_compatible",
    supportsImages:
      parsed.visionModelIds !== undefined
        ? modelIdSupportsImages(parsed.visionModelIds, row.defaultModel)
        : compatibleCredential.supportsImages,
    baseUrl: parsed.baseUrl,
    ...endpointName(parsed.baseUrl),
    ...(parsed.apiProtocol !== undefined ? { apiProtocol: parsed.apiProtocol } : {}),
    ...("hasKey" in parsed
      ? { headerNames: parsed.headerNames }
      : parsed.headers !== undefined
        ? { headerNames: Object.keys(parsed.headers) }
        : {}),
    reasoning: parsed.reasoning ?? false,
    ...(parsed.maxTokens !== undefined ? { maxTokens: parsed.maxTokens } : {}),
    ...(parsed.responseTimeoutMinutes !== undefined
      ? { responseTimeoutMinutes: parsed.responseTimeoutMinutes }
      : {}),
    ...(parsed.contextWindow !== undefined ? { contextWindow: parsed.contextWindow } : {}),
    cacheCapabilities: parsed.cacheCapabilities,
    ...(parsed.maxImagesPerPrompt !== undefined
      ? { maxImagesPerPrompt: parsed.maxImagesPerPrompt }
      : {}),
    ...(parsed.enabledModelIds !== undefined ? { enabledModelIds: enabled } : {}),
    visionModelIds: enabled.filter(
      (id) =>
        connectionModelSettings(parsed, row.provider, id, row).images ??
        operatorVisionModels.has(id),
    ),
    ...(parsed.models ? { modelSettings: parsed.models } : {}),
    ...compatibleModelDefaultsDto(parsed, row),
    ...(messagesLevels.length
      ? { messagesThinkingLevels: Object.fromEntries(messagesLevels) }
      : {}),
    ...(modelThinkingLevels.length
      ? { modelThinkingLevels: Object.fromEntries(modelThinkingLevels) }
      : {}),
    thinkingLevels: compatibleModelThinkingLevels(parsed, row.defaultModel ?? "custom", row),
    modelId: row.defaultModel ?? undefined,
  };
}
