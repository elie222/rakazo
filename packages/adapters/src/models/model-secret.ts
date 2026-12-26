import type { OAuthCredential } from "@earendil-works/pi-ai";
import type { ModelBilling, SecretStore } from "@rakazo/adapter-kit";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type {
  ModelApiProtocol,
  ModelContextLimits,
  ModelSettings,
  ThinkingLevel,
} from "@rakazo/contracts";
import {
  MAX_MODEL_CONTEXT_WINDOW,
  MAX_MODEL_MAX_TOKENS,
  ModelApiProtocolSchema,
  ModelContextLimitsSchema,
  ModelCredentialSchema,
  ModelSettingsSchema,
  parseModelHeaders,
  parseThinkingLevels,
} from "@rakazo/contracts";
import { z } from "zod";
import type { ListedModelDetails } from "./endpoints/listed-model-details.js";
import { ListedModelDetailsSchema, listedDetails } from "./endpoints/listed-model-details.js";
import { readModelCredential } from "./model-credential-read.js";

const CORRUPT_MODEL_SECRET_MESSAGE =
  "Stored model credential is corrupt. Connect the provider again.";

export type StoredModelLimits = ModelContextLimits;

/** Settings saved for individual models, keyed by model id. */
type StoredModelSettings = { models?: Record<string, ModelSettings> };

function parsedModelSettings(value: unknown): StoredModelSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const models: Record<string, ModelSettings> = Object.create(null);
  for (const [modelId, settings] of Object.entries(value)) {
    const parsed = ModelSettingsSchema.safeParse(settings);
    // An empty entry is kept: it means the model's card, not the connection's earlier values.
    if (modelId.trim() && parsed.success) models[modelId] = parsed.data;
  }
  return Object.keys(models).length > 0 ? { models } : {};
}

function parsedListedModels(value: unknown): Record<string, ListedModelDetails> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const listed: Record<string, ListedModelDetails> = Object.create(null);
  for (const [modelId, settings] of Object.entries(value)) {
    const parsed = ListedModelDetailsSchema.safeParse(settings);
    if (modelId.trim() && parsed.success) listed[modelId] = listedDetails(parsed.data);
  }
  return Object.keys(listed).length ? listed : undefined;
}

function serializedModelSettings(secret: StoredModelSettings): StoredModelSettings {
  return parsedModelSettings(secret.models);
}

/** Model settings a connection keeps when its sign-in is refreshed, retired or replaced. */
export type KeptModelSettings = StoredModelSettings & { maxTokens?: number; daybreak?: true };

export function keptModelSettings(secret: StoredModelSecret | undefined): KeptModelSettings {
  if (!secret) return {};
  return {
    ...(secret.maxTokens !== undefined ? { maxTokens: secret.maxTokens } : {}),
    ...(secret.kind === "oauth" && secret.daybreak ? { daybreak: true as const } : {}),
    ...serializedModelSettings(secret),
  };
}

function modelLimits(value: {
  cacheCapabilities?: unknown;
  contextWindow?: unknown;
}): StoredModelLimits {
  const cache = ModelContextLimitsSchema.shape.cacheCapabilities.safeParse(value.cacheCapabilities);
  const window = ModelContextLimitsSchema.shape.contextWindow.safeParse(value.contextWindow);
  return {
    ...(cache.success && cache.data !== undefined ? { cacheCapabilities: cache.data } : {}),
    ...(window.success && window.data !== undefined ? { contextWindow: window.data } : {}),
  };
}

export type StoredModelSecret =
  | ({
      kind: "api_key";
      key: string;
      maxTokens?: number;
      accountId?: string;
      gatewayId?: string;
      projectId?: string;
      region?: string;
      zeroDataRetention?: true;
    } & StoredModelLimits &
      StoredModelSettings)
  | ({
      kind: "oauth";
      reconnectRequired: true;
      maxTokens?: number;
      daybreak?: true;
    } & StoredModelSettings)
  | ({
      kind: "oauth";
      reconnectRequired?: false;
      credential: OAuthCredential;
      /** Provider-reported refresh-token expiry in epoch ms, when sent at sign-in. */
      signInExpiresAt?: number;
      maxTokens?: number;
      daybreak?: true;
    } & StoredModelSettings)
  | ({
      kind: "openai_compatible";
      baseUrl: string;
      apiProtocol?: ModelApiProtocol;
      headers?: Record<string, string>;
      apiKey?: string;
      reasoning?: boolean;
      maxTokens?: number;
      contextWindow?: number;
      visionModelIds?: string[];
      enabledModelIds?: string[];
      maxImagesPerPrompt?: number;
      /** What the server's model list said about the enabled models when last saved. */
      listedModels?: Record<string, ListedModelDetails>;
    } & StoredModelLimits &
      StoredModelSettings)
  | ({
      kind: "cli";
      profileId?: string;
      modelLabels?: Record<string, string>;
      maxTokens?: number;
      enabledModelIds?: string[];
      unresolvedModelIds?: string[];
      /** Thinking levels each offered model supports, as last probed from the CLI. */
      modelThinkingLevels?: Record<string, ThinkingLevel[]>;
    } & StoredModelLimits &
      StoredModelSettings);

function parsedSignInExpiresAt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Provider-reported sign-in end time in epoch ms, when the token exchange returned one. */
export function oauthSignInExpiresAt(credential: OAuthCredential): number | undefined {
  return parsedSignInExpiresAt((credential as Record<string, unknown>).refreshExpires);
}

function readOAuthCredential(value: unknown): OAuthCredential | undefined {
  if (!value || typeof value !== "object") return undefined;
  const parsed = value as Record<string, unknown>;
  if (
    parsed.type === "oauth" &&
    typeof parsed.access === "string" &&
    typeof parsed.refresh === "string" &&
    typeof parsed.expires === "number"
  ) {
    return parsed as OAuthCredential;
  }
  return undefined;
}

function parsedRoutingId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function parsedMaxTokens(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_MODEL_MAX_TOKENS
    ? value
    : undefined;
}

function parsedModelIds(value: unknown): string[] | undefined {
  return Array.isArray(value)
    ? value.filter(
        (modelId): modelId is string => typeof modelId === "string" && modelId.trim().length > 0,
      )
    : undefined;
}

// A pin can outlive the owner's permission to change the bot. This pointer has no secret.
export function revokedCliSecretId(credentialId: string) {
  return `revoked-cli-${credentialId}`;
}

/** A saved login keeps its profile UUID in the credential's secret record ID. */
export const CLI_PROFILE_PREFIX = "cli-profile-";

// The random profile UUID is a cleanup locator, never a credential. Preserve
// it on the connection even if its encrypted catalog is lost or unreadable.
export function profileFromRecordId(id: string) {
  return id.startsWith(CLI_PROFILE_PREFIX)
    ? z.uuid().safeParse(id.slice(CLI_PROFILE_PREFIX.length)).data
    : undefined;
}

/** A host login has no profile (null). Damaged records (undefined) still need pin checks. */
export async function savedCliProfileId(
  secrets: Partial<Pick<SecretStore, "load">> | undefined,
  ciphertext: string | undefined,
  secretId: string,
) {
  const recorded = profileFromRecordId(secretId);
  if (recorded || ciphertext === undefined) return recorded;
  // Older records may have their only cleanup locator in the encrypted catalog.
  if (!secrets?.load) throw new SecretStoreUnavailableError();
  try {
    const secret = parseModelSecret(
      await readModelCredential(
        { load: secrets.load.bind(secrets) },
        ciphertext,
        secretId,
        "connection",
      ),
    );
    // The cleanup job accepts only the UUID generated for an owner sign-in.
    if (secret.kind === "cli")
      return secret.profileId ? z.uuid().safeParse(secret.profileId).data : null;
  } catch (error) {
    // A temporary outage must not discard the only reference to a recoverable login.
    if (error instanceof SecretStoreUnavailableError) throw error;
  }
  return undefined;
}

function parsedModelThinkingLevels(value: unknown): Record<string, ThinkingLevel[]> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const result: Record<string, ThinkingLevel[]> = Object.create(null);
  for (const [rawId, rawLevels] of Object.entries(value as Record<string, unknown>)) {
    const id = rawId.trim();
    if (!id || !Array.isArray(rawLevels)) continue;
    result[id] = parseThinkingLevels(rawLevels);
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function parseModelSecret(plaintext: string): StoredModelSecret {
  const trimmed = plaintext.trim();
  if (!trimmed.startsWith("{")) return { kind: "api_key", key: plaintext };
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    // Treat malformed JSON as a literal API key.
    return { kind: "api_key", key: plaintext };
  }
  if (parsed.kind === "openai_compatible") {
    if (typeof parsed.baseUrl !== "string" || !parsed.baseUrl.trim()) {
      throw new Error(CORRUPT_MODEL_SECRET_MESSAGE);
    }
    const apiProtocol =
      parsed.apiProtocol === undefined
        ? undefined
        : ModelApiProtocolSchema.parse(parsed.apiProtocol);
    const headers = parsed.headers === undefined ? undefined : parseModelHeaders(parsed.headers);
    const apiKey = typeof parsed.apiKey === "string" ? parsed.apiKey : undefined;
    const maxTokens = parsedMaxTokens(parsed.maxTokens);
    const contextWindow =
      typeof parsed.contextWindow === "number" &&
      Number.isInteger(parsed.contextWindow) &&
      parsed.contextWindow >= 1 &&
      parsed.contextWindow <= MAX_MODEL_CONTEXT_WINDOW
        ? parsed.contextWindow
        : undefined;
    const visionModelIds = parsedModelIds(parsed.visionModelIds);
    const enabledModelIds = parsedModelIds(parsed.enabledModelIds);
    const listedModels = parsedListedModels(parsed.listedModels);
    const maxImagesPerPrompt =
      typeof parsed.maxImagesPerPrompt === "number" &&
      Number.isInteger(parsed.maxImagesPerPrompt) &&
      parsed.maxImagesPerPrompt >= 1 &&
      parsed.maxImagesPerPrompt <= 1000
        ? parsed.maxImagesPerPrompt
        : undefined;
    return {
      kind: "openai_compatible",
      baseUrl: parsed.baseUrl.trim(),
      ...(apiProtocol !== undefined ? { apiProtocol } : {}),
      ...(headers !== undefined ? { headers } : {}),
      ...(apiKey ? { apiKey } : {}),
      ...(typeof parsed.reasoning === "boolean" ? { reasoning: parsed.reasoning } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(visionModelIds ? { visionModelIds } : {}),
      ...(enabledModelIds ? { enabledModelIds } : {}),
      ...(maxImagesPerPrompt !== undefined ? { maxImagesPerPrompt } : {}),
      ...(listedModels ? { listedModels } : {}),
      ...modelLimits(parsed),
      ...parsedModelSettings(parsed.models),
    };
  }
  if (parsed.kind === "api_key") {
    if (typeof parsed.key !== "string" || !parsed.key) {
      throw new Error(CORRUPT_MODEL_SECRET_MESSAGE);
    }
    const maxTokens = parsedMaxTokens(parsed.maxTokens);
    const accountId = parsedRoutingId(parsed.accountId);
    const gatewayId = parsedRoutingId(parsed.gatewayId);
    const projectId = parsedRoutingId(parsed.projectId);
    const region = parsedRoutingId(parsed.region);
    return {
      kind: "api_key",
      key: parsed.key,
      ...(parsed.zeroDataRetention === true ? { zeroDataRetention: true as const } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(accountId ? { accountId } : {}),
      ...(gatewayId ? { gatewayId } : {}),
      ...(projectId ? { projectId } : {}),
      ...(region ? { region } : {}),
      ...modelLimits(parsed),
      ...parsedModelSettings(parsed.models),
    };
  }
  if (parsed.kind === "cli") {
    if (
      parsed.profileId !== undefined &&
      (typeof parsed.profileId !== "string" || !parsed.profileId)
    ) {
      throw new Error(CORRUPT_MODEL_SECRET_MESSAGE);
    }
    const maxTokens = parsedMaxTokens(parsed.maxTokens);
    const enabledModelIds = parsedModelIds(parsed.enabledModelIds);
    const modelThinkingLevels = parsedModelThinkingLevels(parsed.modelThinkingLevels);
    return {
      kind: "cli",
      unresolvedModelIds: parsedModelIds(parsed.unresolvedModelIds),
      modelLabels: ModelCredentialSchema.shape.modelLabels.safeParse(parsed.modelLabels).data,
      ...(parsed.profileId ? { profileId: parsed.profileId } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(enabledModelIds ? { enabledModelIds } : {}),
      ...(modelThinkingLevels ? { modelThinkingLevels } : {}),
      ...modelLimits(parsed),
      ...parsedModelSettings(parsed.models),
    };
  }
  if (parsed.kind === "oauth") {
    const maxTokens = parsedMaxTokens(parsed.maxTokens);
    const models = parsedModelSettings(parsed.models);
    const daybreak = parsed.daybreak === true ? { daybreak: true as const } : {};
    if (parsed.reconnectRequired === true) {
      return {
        kind: "oauth",
        reconnectRequired: true,
        ...(maxTokens !== undefined ? { maxTokens } : {}),
        ...daybreak,
        ...models,
      };
    }
    const credential = readOAuthCredential(parsed.credential);
    if (!credential) throw new Error(CORRUPT_MODEL_SECRET_MESSAGE);
    const signInExpiresAt =
      parsedSignInExpiresAt(parsed.signInExpiresAt) ?? oauthSignInExpiresAt(credential);
    return {
      kind: "oauth",
      credential,
      ...(signInExpiresAt !== undefined ? { signInExpiresAt } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...daybreak,
      ...models,
    };
  }
  // Legacy secrets serialize the bare OAuth credential without a kind wrapper.
  if (parsed.type === "oauth") {
    const credential = readOAuthCredential(parsed);
    if (!credential) throw new Error(CORRUPT_MODEL_SECRET_MESSAGE);
    const signInExpiresAt = oauthSignInExpiresAt(credential);
    return {
      kind: "oauth",
      credential,
      ...(signInExpiresAt !== undefined ? { signInExpiresAt } : {}),
    };
  }
  return { kind: "api_key", key: plaintext };
}

export function serializeModelSecret(secret: StoredModelSecret): string {
  if (secret.kind === "oauth") {
    const models = serializedModelSettings(secret);
    const daybreak = secret.daybreak === true ? { daybreak: true as const } : {};
    if (secret.reconnectRequired)
      return JSON.stringify({
        kind: "oauth",
        reconnectRequired: true,
        ...(secret.maxTokens !== undefined ? { maxTokens: secret.maxTokens } : {}),
        ...daybreak,
        ...models,
      });
    const signInExpiresAt = parsedSignInExpiresAt(secret.signInExpiresAt);
    if (
      secret.maxTokens === undefined &&
      !models.models &&
      signInExpiresAt === undefined &&
      !secret.daybreak
    ) {
      return JSON.stringify(secret.credential);
    }
    return JSON.stringify({
      kind: "oauth",
      credential: secret.credential,
      ...(signInExpiresAt !== undefined ? { signInExpiresAt } : {}),
      ...(secret.maxTokens !== undefined ? { maxTokens: secret.maxTokens } : {}),
      ...daybreak,
      ...models,
    });
  }
  if (secret.kind === "cli") {
    const modelThinkingLevels = parsedModelThinkingLevels(secret.modelThinkingLevels);
    return JSON.stringify({
      kind: "cli",
      unresolvedModelIds: secret.unresolvedModelIds,
      modelLabels: secret.modelLabels,
      ...(secret.profileId ? { profileId: secret.profileId } : {}),
      ...(secret.maxTokens !== undefined ? { maxTokens: secret.maxTokens } : {}),
      ...(secret.enabledModelIds !== undefined ? { enabledModelIds: secret.enabledModelIds } : {}),
      ...(modelThinkingLevels ? { modelThinkingLevels } : {}),
      ...modelLimits(secret),
      ...serializedModelSettings(secret),
    });
  }
  if (secret.kind === "openai_compatible") {
    return JSON.stringify({
      kind: "openai_compatible",
      ...modelLimits(secret),
      baseUrl: secret.baseUrl,
      ...(secret.apiProtocol !== undefined
        ? { apiProtocol: ModelApiProtocolSchema.parse(secret.apiProtocol) }
        : {}),
      ...(secret.headers !== undefined ? { headers: parseModelHeaders(secret.headers) } : {}),
      ...(secret.apiKey ? { apiKey: secret.apiKey } : {}),
      ...(secret.reasoning !== undefined ? { reasoning: secret.reasoning } : {}),
      ...(secret.maxTokens !== undefined ? { maxTokens: secret.maxTokens } : {}),
      ...(secret.contextWindow !== undefined ? { contextWindow: secret.contextWindow } : {}),
      ...(secret.visionModelIds !== undefined ? { visionModelIds: secret.visionModelIds } : {}),
      ...(secret.enabledModelIds !== undefined ? { enabledModelIds: secret.enabledModelIds } : {}),
      ...(secret.maxImagesPerPrompt !== undefined
        ? { maxImagesPerPrompt: secret.maxImagesPerPrompt }
        : {}),
      ...(secret.listedModels ? { listedModels: parsedListedModels(secret.listedModels) } : {}),
      ...serializedModelSettings(secret),
    });
  }
  const models = serializedModelSettings(secret);
  if (
    secret.maxTokens === undefined &&
    secret.accountId === undefined &&
    secret.gatewayId === undefined &&
    secret.projectId === undefined &&
    secret.region === undefined &&
    secret.zeroDataRetention === undefined &&
    secret.contextWindow === undefined &&
    secret.cacheCapabilities === undefined &&
    !models.models
  ) {
    return secret.key;
  }
  return JSON.stringify({
    kind: "api_key",
    key: secret.key,
    ...(secret.maxTokens !== undefined ? { maxTokens: secret.maxTokens } : {}),
    ...(secret.accountId ? { accountId: secret.accountId } : {}),
    ...(secret.gatewayId ? { gatewayId: secret.gatewayId } : {}),
    ...(secret.projectId ? { projectId: secret.projectId } : {}),
    ...(secret.region ? { region: secret.region } : {}),
    ...(secret.zeroDataRetention === true ? { zeroDataRetention: true } : {}),
    ...modelLimits(secret),
    ...models,
  });
}

const MIN_REDACTED_HEADER_VALUE_LENGTH = 8;

export function secretValuesToRedact(secret: StoredModelSecret): string[] {
  if (secret.kind === "cli") return [];
  if (secret.kind === "api_key") return secret.key ? [secret.key] : [];
  if (secret.kind === "openai_compatible")
    return [
      secret.apiKey,
      ...Object.values(secret.headers ?? {}).filter(
        (value) => value.length >= MIN_REDACTED_HEADER_VALUE_LENGTH,
      ),
    ].filter((value): value is string => Boolean(value));
  if (secret.reconnectRequired) return [];
  return [secret.credential.access, secret.credential.refresh].filter(Boolean);
}

const STORED_MODEL_SECRET_BILLING = {
  oauth: "subscription",
  api_key: "api_key",
  openai_compatible: "custom_endpoint",
  cli: "subscription",
} as const satisfies Record<StoredModelSecret["kind"], ModelBilling>;

/** Who pays for a call: credits when metered, else the user's stored connection, else the deployment. */
export function modelBilling(funding: {
  credits?: boolean;
  secret?: Pick<StoredModelSecret, "kind">;
}): ModelBilling {
  if (funding.credits) return "credits";
  return funding.secret ? STORED_MODEL_SECRET_BILLING[funding.secret.kind] : "deployment";
}

/**
 * Thinking levels probed for `modelId` on a personal CLI connection: the model's own levels when
 * probed, `"off"` when the model was probed and offered none, and undefined when the model was
 * not probed (or the connection predates probing).
 */
export function cliThinkingLevels(
  secret: StoredModelSecret | undefined,
  modelId: string,
): ThinkingLevel[] | undefined {
  if (secret?.kind !== "cli" || !secret.modelThinkingLevels) return undefined;
  const key = modelId.trim();
  if (!Object.hasOwn(secret.modelThinkingLevels, key)) return undefined;
  const levels = secret.modelThinkingLevels[key] ?? [];
  return levels.length > 0 ? [...levels] : ["off"];
}
