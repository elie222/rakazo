import { createHash } from "node:crypto";
import type { SecretStore } from "@rakazo/adapter-kit";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type { Actor, ModelSettings, ThinkingLevel } from "@rakazo/contracts";
import {
  ConnectionSetupError,
  canonicalPiProviderId,
  selectCompatibleModelCredential,
  usableModelId,
} from "@rakazo/contracts";
import { MODEL_UNPRICED_FOR_CREDITS_ERROR } from "@rakazo/core";
import type { Prisma, PrismaClient, ValidatedCliConnection } from "@rakazo/db";
import {
  chooseModelCredential,
  findModelCredential,
  findModelCredentialById,
  GUEST_ROLE,
  modelCredentialProviderFilter,
  organizationForMember,
} from "@rakazo/db";
import {
  assertPersonalCliAvailable,
  connectablePersonalCli,
  hasOwnerCliProfiles,
} from "../cli-models/personal-cli-connections.js";
import { approvedModelCreditOffering, modelCreditOfferings } from "../model-credits/offerings.js";
import { availableModelCreditOfferings } from "../model-credits/routing.js";
import type { ModelCredentialAuthKind } from "../runtime/pi/models/pi-catalog-availability.js";
import {
  catalogModelAvailableForAuth,
  listAvailablePiCatalog,
  modelCredentialAuthKindFromPlaintext,
  UNAVAILABLE_MODEL_FOR_AUTH_MESSAGE,
} from "../runtime/pi/models/pi-catalog-availability.js";
import type {
  CodexLiveCatalog,
  CodexLiveReadOptions,
} from "../runtime/pi/models/pi-codex-catalog.js";
import { codexLiveListsModel } from "../runtime/pi/models/pi-codex-catalog.js";
import type { CatalogReads } from "../runtime/pi/models/pi-live-catalog.js";
import {
  liveCatalogEntry,
  providerLiveListsModel,
  readOnce,
} from "../runtime/pi/models/pi-live-catalog.js";
import type { PiCatalogEntry } from "../runtime/pi/models/pi-models.js";
import {
  creditsCanPriceModel,
  listPiCatalog,
  offeredCatalog,
  scriptedCatalogEntry,
} from "../runtime/pi/models/pi-models.js";
import { CHATGPT_OAUTH_PROVIDER } from "../runtime/pi/models/pi-oauth.js";
import { OPENAI_COMPATIBLE_PROVIDER_ID } from "../runtime/pi/models/pi-openai-compatible-provider.js";
import { resolveDeploymentModel } from "./deployment-model.js";
import {
  assertAllowedOpenAiCompatibleUrl,
  assertHttpsForKeyedOpenAiCompatibleUrl,
} from "./endpoints/openai-compatible-url.js";
import type { modelCredentialDto } from "./model-connect.js";
import { compatibleModelThinkingLevels } from "./model-connect.js";
import { readModelCredential } from "./model-credential-read.js";
import type { ModelDisplay } from "./model-display.js";
import { loadModelDetails } from "./model-display.js";
import {
  MODEL_PROVIDER_NOT_ALLOWED_ERROR,
  modelProviderAllowed,
  modelProviderAllowlist,
} from "./model-provider-allowlist.js";
import { modelProviderDefinition } from "./model-provider-registry.js";
import type { StoredModelSecret } from "./model-secret.js";
import { parseModelSecret } from "./model-secret.js";
import { connectionModelSettings } from "./model-settings.js";
import { catalogKnowsModel, modelAcceptsImageInput } from "./model-vision.js";

export type ModelCredential = Awaited<ReturnType<typeof findModelCredential>>;

export function isCatalogModelChoice(provider: string, modelId: string) {
  return [...listPiCatalog(), scriptedCatalogEntry].some(
    (item) => item.provider === canonicalPiProviderId(provider) && item.id === modelId,
  );
}

async function credentialLiveListsModel(
  prisma: Prisma.TransactionClient,
  secrets: Pick<SecretStore, "load">,
  userId: string,
  secretId: string,
  provider: string,
  modelId: string,
  codex?: CodexLiveCatalog,
  reads?: CatalogReads,
): Promise<boolean> {
  if (
    await providerLiveListsModel(
      prisma,
      secrets,
      userId,
      secretId,
      provider,
      modelId,
      undefined,
      reads,
    )
  )
    return true;
  if (provider !== "openai-codex" || !codex || !liveCatalogEntry(provider, modelId)) return false;
  const secret = await loadModelSecret(prisma, secrets, userId, secretId, reads);
  return secret ? codexLiveListsModel(codex, userId, secret, modelId) : false;
}

/**
 * Whether this connection can run the model: a bundled model its sign-in or key can call,
 * or one its own live catalog lists. Two accounts of one provider can differ here.
 */
export async function connectionServesModel(
  deps: {
    prisma: PrismaClient;
    secretStore: Pick<SecretStore, "load">;
    codexCatalog?: CodexLiveCatalog;
    reads?: CatalogReads;
    mode?: "display" | "runnable";
  },
  userId: string,
  credential: { secretId: string },
  provider: string,
  modelId: string,
): Promise<boolean> {
  const bundled = isCatalogModelChoice(provider, modelId);
  if (bundled && !modelAuthIsRestricted(provider, modelId)) return true;
  // Models no live catalog lists, such as decision models, are not tied to an account.
  if (!bundled && !liveCatalogEntry(provider, modelId)) return true;
  if (deps.mode === "display" && provider === CHATGPT_OAUTH_PROVIDER) {
    const { secretId } = credential;
    const details = await readOnce(
      deps.reads,
      `catalog-details:${userId}:${secretId}`,
      async () => {
        const row = await deps.prisma.secret.findFirst({
          where: { id: secretId, userId, spaceId: null },
          select: { id: true, ciphertext: true, modelDisplay: true },
        });
        return row && loadModelDetails(deps.prisma, deps.secretStore, userId, row, "catalog");
      },
    );
    if (bundled && (!details || catalogModelAvailableForAuth(provider, modelId, details.kind)))
      return true;
    // Only a subscription can add models from its live account catalog.
    return (
      details?.kind === "oauth" && codexLiveListsModel(deps.codexCatalog, userId, details, modelId)
    );
  }
  if (bundled) {
    return !(await validateStoredModelAuth(
      deps.prisma,
      deps.secretStore,
      userId,
      credential.secretId,
      provider,
      modelId,
      deps.codexCatalog,
      undefined,
      deps.reads,
    ));
  }
  return credentialLiveListsModel(
    deps.prisma,
    deps.secretStore,
    userId,
    credential.secretId,
    provider,
    modelId,
    deps.codexCatalog,
    deps.reads,
  );
}

export function defaultCatalogModelId(
  provider: string,
  credentialPlaintext?: string,
): string | null {
  const authKind = credentialPlaintext
    ? modelCredentialAuthKindFromPlaintext(credentialPlaintext)
    : "disconnected";
  const authByProvider: Partial<Record<string, ModelCredentialAuthKind>> =
    authKind === "disconnected" ? {} : { [provider]: authKind };
  const entries = offeredCatalog(listAvailablePiCatalog(authByProvider)).filter(
    (item) => item.provider === canonicalPiProviderId(provider),
  );
  return usableModelId((entries.find((item) => item.recommended) ?? entries[0])?.id);
}

/**
 * The model and effort a new subscription sign-in saves. Connect forms preselect the key
 * default, so that untouched choice becomes the plan's default; another picked model stays.
 */
export function subscriptionSignInChoice(
  provider: string,
  modelId: string | undefined,
  thinkingLevel: string | null | undefined,
): { modelId: string | undefined; thinkingLevel: string | null | undefined } {
  const definition = modelProviderDefinition(canonicalPiProviderId(provider));
  const preset = definition?.subscriptionModel;
  const untouched = !modelId || modelId === definition?.recommendedModel || modelId === preset?.id;
  if (!preset || !untouched) return { modelId, thinkingLevel };
  return { modelId: preset.id, thinkingLevel: thinkingLevel || preset.thinkingLevel };
}

/** A run pinned to a provider the user has no connection for. */
export const PINNED_PROVIDER_NOT_CONNECTED = "Connect that model provider first";
export const UNKNOWN_PROVIDER_MODEL = "Unknown model for that provider";

export class UnavailableModelForAuthError extends Error {
  constructor(message = UNAVAILABLE_MODEL_FOR_AUTH_MESSAGE) {
    super(message);
    this.name = "UnavailableModelForAuthError";
  }
}

/** A saved model connection's secret was removed after it was chosen. */
export class ModelConnectionGoneError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelConnectionGoneError";
  }
}

export type SpaceCatalogAuth = {
  managedProvider?: string;
  managedProviders?: string[];
  byProvider: Partial<Record<string, ModelCredentialAuthKind>>;
  /** Model-specific kinds. `"disconnected"` blocks the provider fallback. */
  byModel: Partial<
    Record<string, Partial<Record<string, ModelCredentialAuthKind | "disconnected">>>
  >;
  /**
   * Secret id of the credential governing each provider/model slot, so
   * per-account lookups (like the live Codex catalog) stay keyed to the
   * credential that would actually serve the model.
   */
  secretIdByProvider: Partial<Record<string, string>>;
  secretIdByModel: Partial<Record<string, Partial<Record<string, string>>>>;
  /** Each read connection's per-model settings, so the catalog need not decrypt it again. */
  modelSettingsBySecretId?: Partial<Record<string, Record<string, ModelSettings>>>;
};

/** Whether this space would run the model on Rakazo credits rather than a member's own connection. */
export function runsOnHostedCredits(
  auth: SpaceCatalogAuth,
  entry: { provider: string; id: string },
): boolean {
  return (
    (entry.provider === auth.managedProvider ||
      auth.managedProviders?.includes(entry.provider) === true) &&
    !auth.secretIdByModel[entry.provider]?.[entry.id] &&
    !auth.secretIdByProvider[entry.provider]
  );
}

/** Credits refuse a model they cannot price; the member's own connection still runs it. */
export function spaceCanRunCatalogModel(
  auth: SpaceCatalogAuth,
  entry: { provider: string; id: string },
): boolean {
  return !runsOnHostedCredits(auth, entry) || creditsCanPriceModel(entry);
}

/**
 * Auth kinds for the credentials `chooseModelCredential` would select in this space.
 * Each catalog model uses the preference that owns that model id, then the provider
 * preference, then the newest account credential. Only the display catalog may use saved
 * settings without verifying that the selected credential still loads.
 */
export async function modelCredentialAuthKindsForSpace(
  prisma: PrismaClient,
  secretStore: Pick<SecretStore, "load">,
  scope: Pick<Actor, "userId" | "spaceId">,
  hostedProvider?: string,
  mode: "display" | "runnable" = "runnable",
): Promise<SpaceCatalogAuth> {
  const allowlist = modelProviderAllowlist();
  const providers =
    modelCreditOfferings()?.offerings.map((entry) => entry.provider) ??
    (hostedProvider ? [hostedProvider] : []);
  const managedProviders = hostedProvider
    ? (
        await Promise.all(
          [...new Set(providers)].map(async (provider) =>
            (await hasHostedModelCredits(prisma, scope, provider)) ? provider : null,
          ),
        )
      ).filter(
        (provider): provider is string =>
          provider !== null && modelProviderAllowed(allowlist, provider),
      )
    : [];
  const hosted = hostedProvider && managedProviders.includes(hostedProvider);
  // Start with connections so a concurrent detach can only leave an empty list of preferences.
  const accountRows = await prisma.userModelCredential.findMany({
    where: { userId: scope.userId },
    select: {
      id: true,
      provider: true,
      secretId: true,
      updatedAt: true,
      createdAt: true,
      userPreferences: {
        select: { modelId: true, thinkingLevel: true, updatedAt: true },
      },
    },
  });
  // Filter refused providers before loading secrets for catalog choices.
  const rows =
    allowlist === null
      ? accountRows
      : accountRows.filter((row) => modelProviderAllowed(allowlist, row.provider));
  const credentials = rows.map(({ userPreferences, ...credential }) => credential);
  const preferences = rows.flatMap(({ userPreferences, ...credential }) =>
    userPreferences.map((preference) => ({ ...preference, credential })),
  );
  const connectedProviders = new Set(
    credentials.map((credential) => canonicalPiProviderId(credential.provider)),
  );
  const selections: Array<{
    provider: string;
    modelId: string;
    secretId: string;
    modelSpecific: boolean;
  }> = [];
  const slots = [
    ...listPiCatalog(),
    ...preferences.flatMap((preference) =>
      preference.modelId
        ? [
            {
              provider: canonicalPiProviderId(preference.credential.provider),
              id: preference.modelId,
            },
          ]
        : [],
    ),
  ];
  for (const entry of slots) {
    if (!connectedProviders.has(entry.provider)) continue;
    const choice = chooseModelCredential({
      provider: entry.provider,
      modelId: entry.id,
      preferences,
      credentials,
    });
    if (!choice) continue;
    const secretId =
      choice.source === "preference"
        ? choice.preference.credential.secretId
        : choice.credential.secretId;
    const requestedModelId = usableModelId(entry.id);
    selections.push({
      provider: entry.provider,
      modelId: entry.id,
      secretId,
      modelSpecific:
        choice.source === "preference" &&
        requestedModelId !== null &&
        choice.preference.modelId === requestedModelId,
    });
  }
  const empty: SpaceCatalogAuth = {
    managedProvider: hosted ? hostedProvider : undefined,
    ...(modelCreditOfferings() ? { managedProviders } : {}),
    byProvider: {},
    byModel: {},
    secretIdByProvider: {},
    secretIdByModel: {},
    modelSettingsBySecretId: {},
  };
  for (const provider of managedProviders) empty.byProvider[provider] = "api_key";
  if (selections.length === 0) return empty;

  const secrets = await prisma.secret.findMany({
    where: {
      id: { in: [...new Set(selections.map((selection) => selection.secretId))] },
      userId: scope.userId,
      spaceId: null,
    },
    select: { id: true, ciphertext: true, modelDisplay: true },
  });
  const byId = new Map(secrets.map((secret) => [secret.id, secret]));
  // Every catalog model of a provider shares one secret; load each once per operation.
  const kindBySecretId = new Map<string, Promise<ModelCredentialAuthKind | undefined>>();
  const lookupKind = async (secretId: string): Promise<ModelCredentialAuthKind | undefined> => {
    const row = byId.get(secretId);
    if (!row?.ciphertext) return undefined;
    const details = await loadModelDetails(
      prisma,
      secretStore,
      scope.userId,
      row,
      mode === "display" ? "catalog" : "selection",
    );
    if (details?.models) empty.modelSettingsBySecretId![secretId] = details.models;
    return details?.kind;
  };
  const readKind = (secretId: string): Promise<ModelCredentialAuthKind | undefined> => {
    if (!kindBySecretId.has(secretId)) kindBySecretId.set(secretId, lookupKind(secretId));
    return kindBySecretId.get(secretId)!;
  };

  const auth = empty;
  for (const selection of selections) {
    const kind = await readKind(selection.secretId);
    if (selection.modelSpecific) {
      const models = auth.byModel[selection.provider] ?? {};
      models[selection.modelId] = kind ?? "disconnected";
      auth.byModel[selection.provider] = models;
      const secrets = auth.secretIdByModel[selection.provider] ?? {};
      secrets[selection.modelId] = selection.secretId;
      auth.secretIdByModel[selection.provider] = secrets;
      continue;
    }
    if (kind) auth.byProvider[selection.provider] = kind;
    auth.secretIdByProvider[selection.provider] = selection.secretId;
  }
  if (hosted && hostedProvider && !auth.byProvider[hostedProvider])
    auth.byProvider[hostedProvider] = "api_key";
  return auth;
}

export function validateModelAuthAvailability(
  provider: string,
  modelId: string,
  credentialPlaintext?: string,
): string | undefined {
  if (!credentialPlaintext) return undefined;
  const parsed = parseModelSecret(credentialPlaintext);
  if (parsed.kind === "cli") {
    const requested = usableModelId(modelId);
    if (!requested || !(parsed.enabledModelIds ?? []).includes(requested)) {
      return "Choose a model offered by this local CLI connection.";
    }
    return undefined;
  }
  const authKind = modelCredentialAuthKindFromPlaintext(credentialPlaintext);
  const catalogEntry = listPiCatalog().find(
    (item) => item.provider === canonicalPiProviderId(provider) && item.id === modelId,
  );
  if (!catalogModelAvailableForAuth(provider, modelId, authKind, catalogEntry?.auth)) {
    return UNAVAILABLE_MODEL_FOR_AUTH_MESSAGE;
  }
  return undefined;
}

function modelAuthIsRestricted(provider: string, modelId: string): boolean {
  const entry = listPiCatalog().find(
    (item) => item.provider === canonicalPiProviderId(provider) && item.id === modelId,
  );
  if (!entry) return false;
  return (["oauth", "api_key", "openai_compatible", "disconnected"] as const).some(
    (kind) => !catalogModelAvailableForAuth(provider, modelId, kind, entry.auth),
  );
}

/**
 * Ready credential to save as the space default.
 * The first ready credential in `orderedIds` wins, unless it already stores an
 * auth-restricted model and another ready credential can take the new default.
 */
export function selectDefaultCredentialId(input: {
  provider: string;
  modelId: string;
  orderedIds: readonly string[];
  readyIds: readonly string[];
  savedModelId: (credentialId: string) => string | null | undefined;
}): string | undefined {
  const ready = new Set(input.readyIds);
  const preferred = input.orderedIds.find((id) => ready.has(id));
  if (!preferred) return undefined;
  const saved = usableModelId(input.savedModelId(preferred));
  const requested = usableModelId(input.modelId);
  if (!saved || saved === requested) return preferred;
  const alternate = input.orderedIds.find((id) => id !== preferred && ready.has(id));
  if (!alternate || !modelAuthIsRestricted(input.provider, saved)) return preferred;
  return alternate;
}

export type StoredModelAuthRead =
  | { status: "ready"; ownerProfile?: boolean }
  | { status: "unreadable" }
  | { status: "rejected"; message: string };

export type LoadedModelSecret =
  | { status: "missing" }
  | { status: "unreadable"; ciphertext: string }
  | { status: "loaded"; ciphertext: string; plaintext: string };

/** Whether a model on a member's connection accepts image input, as that connection declares it. */
export async function connectedModelSeesImages(
  deps: { prisma: Pick<PrismaClient, "secret">; secretStore: Pick<SecretStore, "load"> },
  userId: string,
  provider: string,
  modelId: string,
  credential: ModelCredential,
  catalogImages?: boolean,
): Promise<boolean> {
  if (catalogImages !== undefined || catalogKnowsModel(provider, modelId))
    return modelAcceptsImageInput(provider, modelId, catalogImages);
  const settings = credential
    ? await loadModelSecret(deps.prisma, deps.secretStore, userId, credential.secretId).then(
        (secret) => (secret ? connectionModelSettings(secret, provider, modelId, credential) : {}),
      )
    : {};
  return modelAcceptsImageInput(provider, modelId, catalogImages ?? settings.images);
}

/**
 * Read a user's account-wide model secret. A missing row or an undecryptable ciphertext is
 * reported, not thrown; a store outage (`SecretStoreUnavailableError`) propagates. With
 * `reads`, one request reads and decrypts each secret once.
 */
export function loadStoredModelSecret(
  prisma: Pick<PrismaClient, "secret">,
  secretStore: Pick<SecretStore, "load">,
  userId: string,
  secretId: string,
  reads?: CatalogReads,
): Promise<LoadedModelSecret> {
  return readOnce<LoadedModelSecret>(reads, `model-secret:${userId}:${secretId}`, async () => {
    const secret = await readOnce(reads, `secret:${userId}:${secretId}`, () =>
      prisma.secret.findFirst({
        where: { id: secretId, userId, spaceId: null },
        select: { id: true, ciphertext: true },
      }),
    );
    if (!secret) return { status: "missing" };
    try {
      const plaintext = await readModelCredential(
        secretStore,
        secret.ciphertext,
        secret.id,
        "selection",
      );
      return { status: "loaded", ciphertext: secret.ciphertext, plaintext };
    } catch (error) {
      if (error instanceof SecretStoreUnavailableError) throw error;
      return { status: "unreadable", ciphertext: secret.ciphertext };
    }
  });
}

/**
 * Listed-only models as the settings saved on the connection that serves each describe them.
 * Bundled models keep the catalog's answer, and an account catalog's answer stays.
 */
export function withLiveModelSettings(
  auth: Pick<
    SpaceCatalogAuth,
    "secretIdByProvider" | "secretIdByModel" | "modelSettingsBySecretId"
  >,
  catalog: PiCatalogEntry[],
): PiCatalogEntry[] {
  return catalog.map((entry) => {
    if (!entry.live || entry.provider === CHATGPT_OAUTH_PROVIDER) return entry;
    const secretId =
      auth.secretIdByModel[entry.provider]?.[entry.id] ?? auth.secretIdByProvider[entry.provider];
    const settings = secretId ? auth.modelSettingsBySecretId?.[secretId]?.[entry.id] : undefined;
    const described = liveCatalogEntry(entry.provider, entry.id, {
      ...settings,
      images: settings?.images ?? entry.images,
      reasoning: settings?.reasoning ?? entry.reasoning,
    });
    return described
      ? {
          ...entry,
          defaultCapabilities: {
            images: entry.images,
            reasoning: entry.reasoning,
            thinkingLevels: liveCatalogEntry(entry.provider, entry.id, { reasoning: true })
              ?.thinkingLevels,
          },
          reasoning: described.reasoning,
          thinkingLevels: described.thinkingLevels,
          images: described.images,
        }
      : entry;
  });
}

/** Load credential auth outside transactions; retain the ref for a transactional recheck. */
export async function prepareStoredModelAuth(
  prisma: Pick<PrismaClient, "secret">,
  secretStore: Pick<SecretStore, "load">,
  userId: string,
  secretId: string,
  provider: string,
  modelId: string,
  live?: CodexLiveCatalog,
  liveOpts?: CodexLiveReadOptions,
  reads?: CatalogReads,
): Promise<{ ref: string | null; auth: StoredModelAuthRead }> {
  const secret = await loadStoredModelSecret(prisma, secretStore, userId, secretId, reads);
  if (secret.status === "missing") return { ref: null, auth: { status: "unreadable" } };
  if (secret.status === "unreadable") {
    return { ref: secret.ciphertext, auth: { status: "unreadable" } };
  }
  const { plaintext } = secret;
  let message: string | undefined;
  try {
    message = validateModelAuthAvailability(provider, modelId, plaintext);
  } catch {
    // A secret that decrypts but does not parse is as unreadable as a corrupt one.
    return { ref: secret.ciphertext, auth: { status: "unreadable" } };
  }
  // validateModelAuthAvailability already parsed the secret without throwing.
  if (!message && connectablePersonalCli(provider)?.descriptor.forOwnerHome) {
    const parsed = parseModelSecret(plaintext);
    return {
      ref: secret.ciphertext,
      auth: {
        status: "ready",
        ownerProfile: parsed.kind === "cli" ? Boolean(parsed.profileId) : undefined,
      },
    };
  }
  if (
    message &&
    (await codexLiveListsModel(live, userId, parseModelSecret(plaintext), modelId, liveOpts))
  ) {
    return { ref: secret.ciphertext, auth: { status: "ready" } };
  }
  return {
    ref: secret.ciphertext,
    auth: message ? { status: "rejected", message } : { status: "ready" },
  };
}

export async function readStoredModelAuth(
  ...args: Parameters<typeof prepareStoredModelAuth>
): Promise<StoredModelAuthRead> {
  return (await prepareStoredModelAuth(...args)).auth;
}

/** Readable rejection when a stored credential cannot call this catalog model. */
export async function validateStoredModelAuth(
  prisma: Pick<PrismaClient, "secret">,
  secretStore: Pick<SecretStore, "load">,
  userId: string,
  secretId: string,
  provider: string,
  modelId: string,
  live?: CodexLiveCatalog,
  liveOpts?: CodexLiveReadOptions,
  reads?: CatalogReads,
): Promise<string | undefined> {
  const auth = await readStoredModelAuth(
    prisma,
    secretStore,
    userId,
    secretId,
    provider,
    modelId,
    live,
    liveOpts,
    reads,
  );
  // Unreadable credentials fail when the run loads them, not as an auth mismatch.
  return auth.status === "rejected" ? auth.message : undefined;
}

/**
 * The ids an openai-compatible connection serves in this space, default first. The
 * secret is account-wide but the default is per space, so the default is unioned in.
 */
export function enabledOpenAiCompatibleModelIds(
  secret: StoredModelSecret | undefined,
  defaultModel: string | null | undefined,
): string[] {
  const listed = secret?.kind === "openai_compatible" ? (secret.enabledModelIds ?? []) : [];
  const ids = [defaultModel, ...listed].map((id) => usableModelId(id));
  return [...new Set(ids.filter((id): id is string => id !== null))];
}

async function loadModelSecret(
  prisma: Pick<PrismaClient, "secret">,
  secretStore: Pick<SecretStore, "load">,
  userId: string,
  secretId: string,
  reads?: CatalogReads,
): Promise<StoredModelSecret | undefined> {
  return parsedModelSecret(
    await loadStoredModelSecret(prisma, secretStore, userId, secretId, reads),
  );
}

function parsedModelSecret(secret: LoadedModelSecret) {
  if (secret.status !== "loaded") return undefined;
  try {
    return parseModelSecret(secret.plaintext);
  } catch {
    // A secret that decrypts but does not parse is as unreadable as a corrupt one.
    return undefined;
  }
}

export type ConnectedModelResolution = {
  /** The connection a role row is pinned to; nothing else may serve it. */
  credentialId?: string | null;
  /** A bot's connection: it serves the model when the member owns it, else selection runs as usual. */
  preferredCredentialId?: string | null;
  hostedProvider?: string;
  codexCatalog?: CodexLiveCatalog;
  reads?: CatalogReads;
  /** Already read by the settings picker, keyed by the account's secret row. */
  displayDetails?: (secretId: string) => Promise<StoredModelSecret | ModelDisplay | undefined>;
  /** A reconnect can recheck credentials against a snapshot without calling the store in a transaction. */
  readSecret?: (secretId: string) => Promise<LoadedModelSecret>;
  /** Preview a connection save using the same runtime selection. */
  replacement?: { credentialId: string; secret: StoredModelSecret; defaultModel?: string | null };
};

/** Keep space/model ownership first, then use another connection that explicitly enables the id. */
export async function findConnectedModelCredential(
  prisma: Pick<PrismaClient, "userModelCredential" | "userModelPreference" | "secret">,
  secretStore: Pick<SecretStore, "load">,
  actor: Pick<Actor, "userId" | "spaceId">,
  provider: string,
  modelId?: string | null,
  resolution: ConnectedModelResolution = {},
): Promise<ModelCredential> {
  if (resolution.credentialId)
    return findModelCredentialById(prisma, actor, resolution.credentialId, provider);
  if (resolution.preferredCredentialId) {
    const preferred = await findModelCredentialById(
      prisma,
      actor,
      resolution.preferredCredentialId,
      provider,
    );
    if (preferred) return preferred;
  }
  let selected = await findModelCredential(prisma, actor, provider, modelId);
  const replacement = resolution.replacement;
  if (
    selected &&
    selected.id === replacement?.credentialId &&
    replacement.defaultModel !== undefined
  ) {
    selected = { ...selected, defaultModel: replacement.defaultModel };
  }
  const readDetails = (credential: { id: string; secretId: string }) => {
    if (resolution.displayDetails) return resolution.displayDetails(credential.secretId);
    if (credential.id === replacement?.credentialId) return Promise.resolve(replacement.secret);
    if (resolution.readSecret)
      return resolution.readSecret(credential.secretId).then(parsedModelSecret);
    return loadModelSecret(
      prisma,
      secretStore,
      actor.userId,
      credential.secretId,
      resolution.reads,
    );
  };
  const enabledModels = async (credential: { id: string; secretId: string }) => {
    const secret = await readDetails(credential);
    return secret?.kind === "openai_compatible" ? secret.enabledModelIds : [];
  };
  const id = usableModelId(modelId);
  if (!selected || !id) return selected;
  if (connectablePersonalCli(provider)?.descriptor.forOwnerHome) {
    // An owned, explicitly pinned connection already returned above. Shared bots and
    // routines can use another of this member's profiles that actually offers the model.
    const offers = (secret: StoredModelSecret | ModelDisplay | undefined) =>
      secret?.kind === "cli" && secret.profileId && secret.enabledModelIds?.includes(id);
    const first = await readDetails(selected);
    if (offers(first)) return selected;
    const others = await prisma.userModelCredential.findMany({
      where: { userId: actor.userId, provider, id: { not: selected.id } },
      orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
    });
    // Only a host-only install can choose the server login implicitly. Saved profiles
    // still count if the volume is later disabled.
    const isHost = (secret: typeof first) => secret?.kind === "cli" && !secret.profileId;
    let hostOnly = !hasOwnerCliProfiles(provider) && isHost(first);
    for (const other of others) {
      const details = await readDetails(other);
      if (offers(details)) return { ...other, defaultModel: null, thinkingLevel: null };
      hostOnly &&= isHost(details);
    }
    return hostOnly ? selected : null;
  }
  if (provider !== OPENAI_COMPATIBLE_PROVIDER_ID) return selected;
  if (selected.defaultModel === id) return selected;
  const preferred = {
    credential: selected,
    enabledModelIds: await enabledModels(selected),
    defaultModel: selected.defaultModel,
  };
  if (preferred.enabledModelIds?.includes(id)) return selected;
  const credentials = await prisma.userModelCredential.findMany({
    where: { userId: actor.userId, provider },
    orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
  });
  const candidates = [];
  for (const credential of credentials) {
    if (credential.id === selected.id) continue;
    candidates.push({
      credential: { ...credential, defaultModel: null, thinkingLevel: null },
      defaultModel: null,
      enabledModelIds: await enabledModels(credential),
    });
  }
  return selectCompatibleModelCredential(preferred, candidates, id)?.credential ?? selected;
}

/** Whether runtime selection finds a readable connection that does not require sign-in again. */
export async function hasReadyModelCredential(
  prisma: PrismaClient,
  secretStore: Pick<SecretStore, "load">,
  actor: Pick<Actor, "userId" | "spaceId">,
  provider: string,
  modelId: string,
  resolution: ConnectedModelResolution & { allowPrivateEndpoint?: boolean } = {},
): Promise<boolean> {
  const reads = resolution.reads ?? new Map();
  const lookup = { ...resolution, reads };
  const credential = await findConnectedModelCredential(
    prisma,
    secretStore,
    actor,
    provider,
    modelId,
    lookup,
  );
  if (!credential) return false;
  const secret = await loadModelSecret(
    prisma,
    secretStore,
    actor.userId,
    credential.secretId,
    reads,
  );
  if (!secret || (secret.kind === "oauth" && secret.reconnectRequired)) return false;
  if (secret.kind === "openai_compatible") {
    try {
      const url = assertAllowedOpenAiCompatibleUrl(secret.baseUrl, {
        allowPrivate: resolution.allowPrivateEndpoint === true,
      });
      assertHttpsForKeyedOpenAiCompatibleUrl(
        url,
        secret.apiKey,
        Boolean(secret.headers && Object.keys(secret.headers).length),
      );
    } catch (error) {
      if (!(error instanceof ConnectionSetupError)) throw error;
      return false;
    }
  }
  if (
    await validateSelectedModelChoice(
      prisma,
      secretStore,
      actor,
      provider,
      modelId,
      credential,
      lookup,
    )
  )
    return false;
  const auth = await readStoredModelAuth(
    prisma,
    secretStore,
    actor.userId,
    credential.secretId,
    provider,
    modelId,
    resolution.codexCatalog,
    undefined,
    reads,
  );
  return auth.status === "ready";
}

export type BotModelChangeDeps = {
  hostedProvider?: string;
  prisma: PrismaClient;
  secretStore: Pick<SecretStore, "load">;
  codexCatalog?: CodexLiveCatalog;
  refreshExpiredCredential: (
    scope: { userId: string; spaceId: string },
    secretId: string,
    provider: string,
  ) => void;
  /** The space's default model, used for the thinking-level check when the bot has none. */
  defaultModel: () => Promise<{
    provider: string | null;
    model: string | null;
    credentialId?: string | null;
  }>;
};

export type BotModelChangeResult =
  | {
      ok: true;
      provider: string | null;
      model: string | null;
      thinkingLevel: string | null;
      validatedCli?: ValidatedCliConnection;
    }
  | { ok: false; error: string };

/**
 * The rules for changing a bot's model and thinking level. `provider` and `model`
 * are the values the bot will have; `current` is what it has now. Settings resend
 * the saved model on every save, so the model checks run only when it changes.
 */
export async function validateBotModelChange(
  deps: BotModelChangeDeps,
  input: {
    userId: string;
    spaceId: string;
    provider: string | null;
    model: string | null;
    thinkingLevel?: string | null;
    /** The member's own connection to run the model on. */
    credentialId?: string | null;
    current?: { provider: string | null; model: string | null; credentialId?: string | null };
  },
): Promise<BotModelChangeResult> {
  const scope = { userId: input.userId, spaceId: input.spaceId };
  const { provider, model } = input;
  const credentialId = input.credentialId ?? null;
  const changing =
    provider !== input.current?.provider ||
    model !== input.current?.model ||
    credentialId !== (input.current?.credentialId ?? null);
  let validatedCli: ValidatedCliConnection | undefined;
  if (changing && provider && model) {
    if (!modelProviderAllowed(modelProviderAllowlist(), provider)) {
      return { ok: false, error: MODEL_PROVIDER_NOT_ALLOWED_ERROR };
    }
    const hosted =
      !credentialId &&
      Boolean(deps.hostedProvider) &&
      (await hasHostedModelCredits(deps.prisma, scope, provider));
    const credential = hosted
      ? null
      : await findConnectedModelCredential(deps.prisma, deps.secretStore, scope, provider, model, {
          credentialId,
        });
    if (!credential) {
      if (
        hosted &&
        (modelCreditOfferings()
          ? approvedModelCreditOffering(provider, model)
          : isCatalogModelChoice(provider, model))
      ) {
        if (!creditsCanPriceModel({ provider, id: model }))
          return { ok: false, error: MODEL_UNPRICED_FOR_CREDITS_ERROR };
        const allowed = listPiCatalog().find(
          (entry) => entry.provider === provider && entry.id === model,
        )?.thinkingLevels;
        if (
          input.thinkingLevel &&
          allowed &&
          !allowed.some((level) => level === input.thinkingLevel)
        )
          return { ok: false, error: "Unsupported thinking level" };
        return { ok: true, provider, model, thinkingLevel: input.thinkingLevel ?? null };
      }
      return { ok: false, error: PINNED_PROVIDER_NOT_CONNECTED };
    }
    const inCatalog =
      isCatalogModelChoice(provider, model) ||
      (await credentialLiveListsModel(
        deps.prisma,
        deps.secretStore,
        input.userId,
        credential.secretId,
        provider,
        model,
        deps.codexCatalog,
      ));
    const isPersonalCli = connectablePersonalCli(provider) !== undefined;
    const reads: CatalogReads = new Map();
    if (isPersonalCli) {
      if (hasOwnerCliProfiles(provider)) {
        const snapshot = await loadStoredModelSecret(
          deps.prisma,
          deps.secretStore,
          input.userId,
          credential.secretId,
          reads,
        );
        if (snapshot.status !== "loaded")
          return { ok: false, error: PINNED_PROVIDER_NOT_CONNECTED };
        validatedCli = {
          userId: input.userId,
          id: credential.id,
          secretId: credential.secretId,
          catalogHash: createHash("sha256").update(snapshot.ciphertext).digest("hex"),
        };
      }
      try {
        await assertPersonalCliAvailable(
          provider,
          {
            prisma: deps.prisma,
            billingEnabled: Boolean(deps.hostedProvider),
          },
          "selection",
        );
      } catch (error) {
        if (error instanceof ConnectionSetupError) return { ok: false, error: error.message };
        throw error;
      }
    }
    if (provider === OPENAI_COMPATIBLE_PROVIDER_ID || isPersonalCli) {
      const error = await validateSelectedModelChoice(
        deps.prisma,
        deps.secretStore,
        scope,
        provider,
        model,
        credential,
        { credentialId, reads },
      );
      if (error) return { ok: false, error };
    } else if (!inCatalog && credential.defaultModel !== model) {
      return { ok: false, error: UNKNOWN_PROVIDER_MODEL };
    }
    if (inCatalog) {
      const authError = await validateStoredModelAuth(
        deps.prisma,
        deps.secretStore,
        input.userId,
        credential.secretId,
        provider,
        model,
        deps.codexCatalog,
        {
          onExpiredToken: () => deps.refreshExpiredCredential(scope, credential.secretId, provider),
        },
      );
      if (authError) return { ok: false, error: authError };
    }
  }
  const thinkingLevel = input.thinkingLevel ?? null;
  if (thinkingLevel) {
    const defaults = provider && model ? null : await deps.defaultModel();
    const effectiveProvider = provider ?? defaults?.provider;
    const effectiveModelId = model ?? defaults?.model;
    if (effectiveProvider && effectiveModelId) {
      const resolution =
        defaults || changing
          ? { credentialId: defaults ? defaults.credentialId : credentialId }
          : { preferredCredentialId: credentialId };
      const { allowed } = await prepareAllowedThinkingLevels(
        deps,
        scope,
        effectiveProvider,
        effectiveModelId,
        resolution,
      );
      if (allowed && !allowed.includes(thinkingLevel)) {
        return { ok: false, error: `Thinking level must be one of: ${allowed.join(", ")}` };
      }
    }
  }
  return { ok: true, provider, model, thinkingLevel, validatedCli };
}

/**
 * Thinking levels a caller may set for a provider/model. Catalog models answer from
 * `thinkingLevels`; unknown catalog ids return undefined (no check). OpenAI-compatible
 * connections advertise the endpoint's levels for every enabled model id.
 */
export async function prepareAllowedThinkingLevels(
  deps: Pick<BotModelChangeDeps, "prisma" | "secretStore">,
  actor: Pick<Actor, "userId" | "spaceId">,
  provider: string,
  modelId: string,
  resolution: ConnectedModelResolution = {},
): Promise<{
  allowed: string[] | undefined;
  secret?: { id: string; ciphertext: string };
  enabledModelIds?: string[];
  storedEnabledModelIds?: string[];
}> {
  const isPersonalCli = connectablePersonalCli(provider) !== undefined;
  if (provider !== OPENAI_COMPATIBLE_PROVIDER_ID && !isPersonalCli) {
    return {
      allowed: listPiCatalog().find(
        (item) => item.provider === canonicalPiProviderId(provider) && item.id === modelId,
      )?.thinkingLevels,
    };
  }
  const credential = await findConnectedModelCredential(
    deps.prisma,
    deps.secretStore,
    actor,
    provider,
    modelId,
    resolution,
  );
  if (!credential) return { allowed: isPersonalCli ? undefined : ["off"] };
  const secret = await loadStoredModelSecret(
    deps.prisma,
    deps.secretStore,
    actor.userId,
    credential.secretId,
  );
  if (isPersonalCli) {
    let parsed: StoredModelSecret | undefined;
    if (secret.status === "loaded") {
      try {
        parsed = parseModelSecret(secret.plaintext);
      } catch {
        // Unreadable connections must not advertise reasoning support.
      }
    }
    return {
      allowed: cliThinkingLevels(parsed, modelId),
      secret:
        secret.status === "missing"
          ? undefined
          : { id: credential.secretId, ciphertext: secret.ciphertext },
    };
  }
  return {
    ...compatibleThinkingLevels(
      credential,
      secret.status === "loaded" ? secret.plaintext : undefined,
      modelId,
    ),
    secret:
      secret.status === "missing"
        ? undefined
        : { id: credential.secretId, ciphertext: secret.ciphertext },
  };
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

/**
 * Thinking levels for `modelId` on an openai-compatible connection whose secret is
 * `plaintext`: the endpoint's levels for any enabled id, otherwise only "off".
 */
export function compatibleThinkingLevels(
  row: Parameters<typeof modelCredentialDto>[0],
  plaintext: string | undefined,
  modelId: string,
) {
  let parsed: StoredModelSecret | undefined;
  let levels: string[] | undefined;
  if (plaintext !== undefined) {
    try {
      parsed = parseModelSecret(plaintext);
      if (parsed.kind === "openai_compatible")
        levels = compatibleModelThinkingLevels(parsed, modelId.trim(), row);
    } catch {
      // Unreadable connections must not advertise reasoning support.
    }
  }
  const enabled = enabledOpenAiCompatibleModelIds(parsed, row.defaultModel);
  return {
    allowed:
      parsed?.kind === "openai_compatible" &&
      (parsed.enabledModelIds === undefined || enabled.includes(modelId.trim()))
        ? (levels ?? ["off"])
        : ["off"],
    enabledModelIds: enabled,
    storedEnabledModelIds:
      parsed?.kind === "openai_compatible" ? parsed.enabledModelIds : undefined,
  };
}

export async function validateConnectedModelChoice(
  prisma: Prisma.TransactionClient,
  secretStore: Pick<SecretStore, "load">,
  actor: Pick<Actor, "userId" | "spaceId">,
  provider: string,
  modelId: string,
  resolution: ConnectedModelResolution = {},
) {
  if (resolution.hostedProvider && (await hasHostedModelCredits(prisma, actor, provider))) {
    return (
      modelCreditOfferings()
        ? approvedModelCreditOffering(provider, modelId)
        : isCatalogModelChoice(provider, modelId)
    )
      ? undefined
      : UNKNOWN_PROVIDER_MODEL;
  }
  const credential = await findConnectedModelCredential(
    prisma,
    secretStore,
    actor,
    provider,
    modelId,
    resolution,
  );
  return validateSelectedModelChoice(
    prisma,
    secretStore,
    actor,
    provider,
    modelId,
    credential,
    resolution,
  );
}

async function validateSelectedModelChoice(
  prisma: Prisma.TransactionClient,
  secretStore: Pick<SecretStore, "load">,
  actor: Pick<Actor, "userId" | "spaceId">,
  provider: string,
  modelId: string,
  credential: ModelCredential,
  resolution: ConnectedModelResolution,
) {
  if (!credential) return PINNED_PROVIDER_NOT_CONNECTED;
  if (!usableModelId(modelId)) return UNKNOWN_PROVIDER_MODEL;
  // Compatible catalog entries are placeholders, not evidence that this
  // connection enables that id. Only legacy connections keep that exception.
  if (provider !== OPENAI_COMPATIBLE_PROVIDER_ID) {
    if (
      isCatalogModelChoice(provider, modelId) ||
      (await credentialLiveListsModel(
        prisma,
        secretStore,
        actor.userId,
        credential.secretId,
        provider,
        modelId,
        resolution.codexCatalog,
        resolution.reads,
      ))
    ) {
      return undefined;
    }
    const secret = await loadModelSecret(
      prisma,
      secretStore,
      actor.userId,
      credential.secretId,
      resolution.reads,
    );
    if (secret?.kind === "cli") {
      if (!secret.profileId && connectablePersonalCli(provider)) {
        try {
          await assertPersonalCliAvailable(provider, { prisma });
        } catch (error) {
          if (error instanceof ConnectionSetupError) return error.message;
          throw error;
        }
      }
      const enabled = [
        ...new Set(
          [secret.profileId ? null : credential.defaultModel, ...(secret.enabledModelIds ?? [])]
            .map((id) => usableModelId(id))
            .filter((id): id is string => id !== null),
        ),
      ];
      return enabled.includes(modelId.trim()) ? undefined : UNKNOWN_PROVIDER_MODEL;
    }
    return UNKNOWN_PROVIDER_MODEL;
  }
  return validateCompatibleModel(
    prisma,
    secretStore,
    actor,
    provider,
    modelId,
    credential,
    resolution,
  );
}

export async function validateCompatibleModel(
  prisma: Pick<PrismaClient, "userModelPreference" | "secret">,
  secretStore: Pick<SecretStore, "load">,
  actor: Pick<Actor, "userId" | "spaceId">,
  provider: string,
  modelId: string,
  credential: NonNullable<ModelCredential>,
  resolution: ConnectedModelResolution,
) {
  const savedChoice = await prisma.userModelPreference.findFirst({
    where: {
      userId: actor.userId,
      modelId,
      credential: { userId: actor.userId, provider },
      ...(resolution.credentialId ? { credentialId: resolution.credentialId } : {}),
    },
    select: { credentialId: true },
  });
  if (savedChoice) return undefined;
  const secret = await loadModelSecret(
    prisma,
    secretStore,
    actor.userId,
    credential.secretId,
    resolution.reads,
  );
  if (secret?.kind === "openai_compatible" && secret.enabledModelIds === undefined)
    return undefined;
  const enabled = secret && enabledOpenAiCompatibleModelIds(secret, credential.defaultModel);
  return enabled?.includes(modelId.trim()) ? undefined : UNKNOWN_PROVIDER_MODEL;
}

export type ModelChoice = {
  modelProvider: string | null;
  modelId: string | null;
  thinkingLevel: string | null;
  /** The bot's preferred connection for its model. */
  modelCredentialId?: string | null;
};

/**
 * The model a queued run will use. `modelPinned` is the choice captured when the
 * run was created. Model columns written later only record the attempt, so a
 * routine that follows its bot still follows the bot after a resume.
 */
export function runModelChoice(
  run: ModelChoice & { modelPinned?: boolean },
  bot: ModelChoice,
): ModelChoice {
  if (run.modelPinned && run.modelProvider && usableModelId(run.modelId)) {
    return {
      modelProvider: run.modelProvider,
      modelId: run.modelId,
      thinkingLevel: run.thinkingLevel,
    };
  }
  return {
    modelProvider: bot.modelProvider,
    modelId: bot.modelId,
    thinkingLevel: bot.thinkingLevel,
    ...(bot.modelCredentialId ? { modelCredentialId: bot.modelCredentialId } : {}),
  };
}

/** The model columns a routine's run starts with; empty when it follows the bot. */
export function routineRunModelPin(routine: ModelChoice): {
  modelProvider?: string;
  modelId?: string;
  thinkingLevel?: string | null;
  modelPinned?: true;
} {
  if (!routine.modelProvider || !routine.modelId) return {};
  return {
    modelProvider: routine.modelProvider,
    modelId: routine.modelId,
    thinkingLevel: routine.thinkingLevel,
    modelPinned: true,
  };
}

/** Only an explicit choice survives a background job, never an attempted model or login. */
export async function completionModelPin(
  tx: Prisma.TransactionClient,
  {
    spaceId,
    userId,
    botId,
    threadId,
  }: { spaceId: string; userId: string; botId: string; threadId: string },
  runId: string | null,
) {
  if (!runId) return {};
  const origin = await tx.run.findFirst({
    where: { id: runId, spaceId, userId, botId, threadId, modelPinned: true },
    select: { modelProvider: true, modelId: true, thinkingLevel: true },
  });
  return origin ? routineRunModelPin(origin) : {};
}

/** Why a pinned model cannot run on the credential that was found for it. */
export function pinnedModelCredentialError(
  choice: ModelChoice,
  credential: { defaultModel: string | null } | null,
): string | undefined {
  if (!choice.modelProvider || !usableModelId(choice.modelId)) return undefined;
  if (!credential) return PINNED_PROVIDER_NOT_CONNECTED;
  // The enabled list lives in the secret, so the run path checks openai-compatible and CLI ids.
  if (
    choice.modelProvider === OPENAI_COMPATIBLE_PROVIDER_ID ||
    connectablePersonalCli(choice.modelProvider)
  ) {
    return undefined;
  }
  const modelId = usableModelId(choice.modelId);
  if (
    modelId &&
    !isCatalogModelChoice(choice.modelProvider, modelId) &&
    !liveCatalogEntry(choice.modelProvider, modelId) &&
    credential.defaultModel !== modelId
  ) {
    return UNKNOWN_PROVIDER_MODEL;
  }
  return undefined;
}

/**
 * A server key is available only to a funded organization and only for its configured provider.
 * A personal connection takes precedence over hosted credits in every funding mode.
 */
export async function hasHostedModelCredits(
  prisma: Prisma.TransactionClient,
  scope: { userId: string; spaceId: string },
  provider: string,
  allowPersonal = false,
): Promise<boolean> {
  const deployment = resolveDeploymentModel();
  if (
    !deployment.configured ||
    (modelCreditOfferings()
      ? !modelCreditOfferings()!.offerings.some((entry) => entry.provider === provider)
      : deployment.provider !== provider)
  )
    return false;
  const space = await prisma.space.findFirst({
    where: {
      id: scope.spaceId,
      organization: { members: { some: { userId: scope.userId, role: { not: GUEST_ROLE } } } },
    },
    select: {
      organization: { select: { modelCredits: { select: { mode: true, balanceMicros: true } } } },
    },
  });
  // A guest in someone's shared Space is paid for by their own organization.
  const guestPayer = space ? null : await organizationForMember(prisma, scope);
  const credits = space
    ? space.organization.modelCredits
    : guestPayer
      ? await prisma.modelCreditAccount.findUnique({
          where: { organizationId: guestPayer.organizationId },
          select: { mode: true, balanceMicros: true },
        })
      : null;
  if (credits?.mode !== "credits" && (!credits || credits.balanceMicros <= 0n)) return false;
  if (allowPersonal) return true;
  return !(await prisma.userModelCredential.findFirst({
    where: { userId: scope.userId, provider: modelCredentialProviderFilter(provider) },
    select: { id: true },
  }));
}

/** A saved credit route must still name the exact approved offering, even if BYOK exists. */
export async function validateCreditOfferingChoice(
  prisma: PrismaClient,
  secrets: Pick<SecretStore, "load">,
  scope: { userId: string; spaceId: string },
  provider: string,
  modelId: string,
  offeringId: string,
  reads?: CatalogReads,
) {
  return (
    approvedModelCreditOffering(provider, modelId)?.id === offeringId &&
    (await hasHostedModelCredits(prisma, scope, provider, true)) &&
    (await availableModelCreditOfferings(prisma, secrets, { offeringId, reads })).length > 0
  );
}
