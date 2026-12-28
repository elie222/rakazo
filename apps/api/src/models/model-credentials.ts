import { ORPCError } from "@orpc/server";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type { CodexLiveCatalog, LoadedModelSecret } from "@rakazo/adapters";
import {
  assertInboundCliReplacement,
  assertInboundMainModel,
  assertModelProviderAllowed,
  buildModelConnectPlaintext,
  CHATGPT_OAUTH_PROVIDER,
  CLI_PROFILE_PREFIX,
  cliThinkingLevels,
  codexLiveListsModel,
  compatibleEndpointPreset,
  compatibleThinkingLevels,
  connectablePersonalCli,
  dataRetentionForConnect,
  daybreakForConnect,
  defaultCatalogModelId,
  enabledOpenAiCompatibleModelIds,
  keptModelSettings,
  listPiCatalog,
  liveCatalogEntry,
  loadStoredModelSecret,
  modelCredentialDto,
  modelDisplay,
  ownerCliCleanupJob,
  parseModelSecret,
  persistPreparedSecret,
  prepareAllowedThinkingLevels as prepareModelThinkingLevels,
  probeOpenAiCompatibleModelDetails,
  probePersonalCliModels,
  profileFromRecordId,
  providerCatalogCache,
  readModelCredential,
  releaseRoutineBackoffs,
  resolveCodexOAuthDefaultModel,
  revokedCliSecretId,
  savedCliProfileId,
  updateStoredModelSecret,
  validateModelAuthAvailability,
  verifyCatalogProviderApiKey,
  verifyOpenAiCompatibleApiKey,
  withModelSettings,
} from "@rakazo/adapters";
import type {
  Actor,
  ModelConnectInput,
  ModelCredential,
  ModelSettingsSave,
  SettingsScope,
  ThinkingLevel,
} from "@rakazo/contracts";
import {
  ConnectionSetupError,
  canonicalPiProviderId,
  MAX_MODEL_SETTINGS_PER_CONNECTION,
  modelOutputLeavesInputRoom,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  storedPiProviderIds,
  usableModelId,
} from "@rakazo/contracts";
import {
  ClientError,
  catalogEntryFor,
  clampCatalogThinkingLevel,
  isAbortError,
  modelSettingsDefaults,
} from "@rakazo/core";
import {
  canEditBotRecord,
  deleteUnreferencedCredentialSecret,
  findNewestUserModelCredential,
  getModelRole,
  isOwnerRole,
  modelCredentialProviderFilter,
  modelRoleTarget,
  organizationPolicyForSpace,
  Prisma,
  runAsSystem,
  runAsSystemInTransaction,
  saveModelPreference,
  withTransactionRetry,
  writeModelRole,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { assertNoDanglingModelPins } from "../bots/model-pins.js";
import { mayUsePrivateEndpoint } from "../integrations/mcp-servers.js";
import type { RouterDeps } from "../router.js";
import type { ConnectionCredentials } from "./model-connection-errors.js";
import { modelConnectionErrorMessage, modelConnectionRefusal } from "./model-connection-errors.js";

export function prepareAllowedThinkingLevels(
  deps: RouterDeps,
  actor: Actor,
  provider: string,
  modelId: string,
  resolution?: { credentialId?: string | null },
) {
  return prepareModelThinkingLevels(
    { prisma: deps.prisma, secretStore: deps.secrets },
    actor,
    provider,
    modelId,
    resolution,
  );
}

async function allowedThinkingLevels(
  ...args: Parameters<typeof prepareAllowedThinkingLevels>
): Promise<string[] | undefined> {
  return (await prepareAllowedThinkingLevels(...args)).allowed;
}

export async function requirePersonalModels(deps: RouterDeps, actor: Actor) {
  if (!(await organizationPolicyForSpace(deps.prisma, actor.spaceId)).allowPersonalModels)
    throw new ClientError(
      "FORBIDDEN",
      "Your organization doesn't allow personal model connections.",
    );
}

/**
 * The connection a save updates: the named one, none for a new one, or the provider's
 * newest for apps that predate several connections per provider.
 */
export async function modelConnectionTarget(
  deps: RouterDeps,
  actor: Actor,
  provider: string,
  credentialId: string | null | undefined,
) {
  await requirePersonalModels(deps, actor);
  if (credentialId === null) return null;
  if (credentialId === undefined)
    return findNewestUserModelCredential(deps.prisma, actor, provider);
  const credential = await deps.prisma.userModelCredential.findFirst({
    where: {
      id: credentialId,
      userId: actor.userId,
      provider: modelCredentialProviderFilter(provider),
    },
  });
  if (!credential) throw new ORPCError("NOT_FOUND", { message: "Connection not found" });
  return credential;
}

/** `base`, or `base 2`, `base 3`… when another connection already has that name. */
function nextConnectionLabel(base: string, taken: readonly string[]): string {
  const names = new Set(taken.map((label) => label.trim().toLowerCase()));
  if (!names.has(base.toLowerCase())) return base;
  let index = 2;
  while (names.has(`${base} ${index}`.toLowerCase())) index += 1;
  return `${base} ${index}`;
}

type ModelCredentialInput = {
  provider: string;
  /** The connection to update, or null to add one. */
  credentialId: string | null;
  plaintext: string;
  label?: string;
  modelId?: string;
  thinkingLevel?: string | null;
  /** False keeps the current main model. */
  makeDefault?: boolean;
  /** Which copy of the member's models makeDefault sets; omitted means the one that applies. */
  scope?: SettingsScope;
  supportsImages?: boolean;
  signal?: AbortSignal;
  /** Becomes the main model only while there is none. */
  keepExistingDefault?: boolean;
  /** The stored copy whose settings this replacement preserves. */
  retireCliProfileId?: string;
  claimCliProfileId?: string;
  completeCliSignIn?: (tx: Prisma.TransactionClient, result: ModelCredential) => Promise<void>;
  expectedSecret?: { id: string; ciphertext: string | null };
};

export async function prepareModelCredential(
  deps: RouterDeps,
  actor: Actor,
  input: ModelCredentialInput,
  codexCatalog: CodexLiveCatalog,
) {
  throwIfAborted(input.signal);
  assertModelProviderAllowed(input.provider);
  const parsedSecret = parseModelSecret(input.plaintext);
  const requestedModelId = usableModelId(input.modelId);
  const resolvedCodexModelId =
    canonicalPiProviderId(input.provider) === CHATGPT_OAUTH_PROVIDER &&
    parsedSecret.kind === "oauth"
      ? await resolveCodexOAuthDefaultModel(
          codexCatalog,
          actor.userId,
          parsedSecret,
          requestedModelId,
          { signal: input.signal },
        )
      : requestedModelId;
  const authError = resolvedCodexModelId
    ? validateModelAuthAvailability(input.provider, resolvedCodexModelId, input.plaintext)
    : undefined;
  // The backend's live catalog can clear a static OAuth exclusion for the
  // account this credential signs into (e.g. Codex Spark on ChatGPT plans).
  if (
    authError &&
    resolvedCodexModelId &&
    !(await codexLiveListsModel(codexCatalog, actor.userId, parsedSecret, resolvedCodexModelId))
  ) {
    throw new ORPCError("BAD_REQUEST", { message: authError });
  }
  const defaultModel =
    resolvedCodexModelId ??
    defaultCatalogModelId(input.provider, input.plaintext) ??
    usableModelId(deps.env.defaultModel);
  // A compatible connect may enable its new default, so judge it by the secret being saved.
  const allowedThinking = !defaultModel
    ? undefined
    : input.provider === OPENAI_COMPATIBLE_PROVIDER_ID
      ? compatibleThinkingLevels(
          { id: "", provider: input.provider, label: "", defaultModel },
          input.plaintext,
          defaultModel,
        ).allowed
      : parsedSecret.kind === "cli"
        ? cliThinkingLevels(parsedSecret, defaultModel)
        : await allowedThinkingLevels(deps, actor, input.provider, defaultModel);
  // Selecting another model on a saved login does not issue a new sign-in.
  // The write still compares the source snapshot before reusing its secret.
  const previous = input.expectedSecret;
  const stored =
    input.credentialId &&
    previous?.ciphertext &&
    parsedSecret.kind === "cli" &&
    parsedSecret.profileId &&
    !input.claimCliProfileId
      ? { id: previous.id, ciphertext: previous.ciphertext, reuse: true }
      : await deps.secrets.put(
          input.plaintext,
          {
            operationId: "cred",
            traceId: "cred",
            spaceId: actor.spaceId,
            userId: actor.userId,
            signal: input.signal ?? new AbortController().signal,
          },
          ...(input.claimCliProfileId
            ? [{ recordId: CLI_PROFILE_PREFIX + input.claimCliProfileId }]
            : []),
        );
  return { stored, defaultModel, allowedThinking };
}

/** Create-only: null when the provider is already connected. */
export async function createImportedModelCredential(
  tx: Prisma.TransactionClient,
  actor: Actor,
  input: ModelCredentialInput,
  prepared: Awaited<ReturnType<typeof prepareModelCredential>>,
) {
  const existing = await tx.userModelCredential.findFirst({
    where: { userId: actor.userId, provider: { in: storedPiProviderIds(input.provider) } },
    select: { id: true },
  });
  if (existing) return null;
  return writeModelCredential(tx, actor, input, prepared);
}

function isRepairingDroppedCliMain(
  mainPrimary: { credentialId?: string | null; modelId: string } | null | undefined,
  credentialId: string,
  secret: ReturnType<typeof parseModelSecret>,
): boolean {
  return (
    secret.kind === "cli" &&
    mainPrimary?.credentialId === credentialId &&
    !(secret.enabledModelIds ?? []).includes(mainPrimary.modelId)
  );
}

async function assertReconnectModelPins(
  deps: RouterDeps,
  actor: Actor,
  input: { scope?: SettingsScope; makeDefault?: boolean },
  credential: { id: string; provider?: string },
  saved: ReturnType<typeof parseModelSecret>,
  modelId: string,
  tx?: Prisma.TransactionClient,
  snapshots = new Map<string, LoadedModelSecret>(),
) {
  const prisma = tx ?? deps.prisma;
  const target = await modelRoleTarget(prisma, actor, input.scope);
  const mainRole =
    input.makeDefault === false && saved.kind === "cli"
      ? await getModelRole(prisma, target, "main")
      : undefined;
  const repairingDroppedCliMain = isRepairingDroppedCliMain(
    mainRole?.primary,
    credential.id,
    saved,
  );
  const replacingMainDefault =
    input.makeDefault !== false || repairingDroppedCliMain
      ? {
          spaceId: target.scope === "space" ? actor.spaceId : null,
        }
      : undefined;
  await assertNoDanglingModelPins(
    deps,
    actor,
    credential,
    saved,
    modelId,
    replacingMainDefault,
    tx,
    async (secretId) => {
      const cached = snapshots.get(secretId);
      if (!tx) {
        if (cached) return cached;
        const secret = await loadStoredModelSecret(prisma, deps.secrets, actor.userId, secretId);
        snapshots.set(secretId, secret);
        return secret;
      }
      const current = await tx.secret.findFirst({
        where: { id: secretId, userId: actor.userId, spaceId: null },
        select: { ciphertext: true },
      });
      if (
        !cached ||
        (cached.status === "missing" ? undefined : cached.ciphertext) !== current?.ciphertext
      )
        throw new ORPCError("CONFLICT", { message: "Model credentials changed; retry." });
      return cached;
    },
  );
}

async function writeModelCredential(
  tx: Prisma.TransactionClient,
  actor: Actor,
  input: ModelCredentialInput,
  prepared: Awaited<ReturnType<typeof prepareModelCredential>>,
) {
  const { stored, defaultModel, allowedThinking } = prepared;
  throwIfAborted(input.signal);
  const existing = input.credentialId
    ? await tx.userModelCredential.findFirst({
        where: {
          id: input.credentialId,
          userId: actor.userId,
          provider: { in: storedPiProviderIds(input.provider) },
        },
      })
    : null;
  // A connection removed while this save was in flight stays removed.
  if (input.credentialId && !existing)
    throw new ORPCError("NOT_FOUND", { message: "Connection not found" });
  if (existing && input.expectedSecret) {
    const current = await tx.secret.findFirst({
      where: { id: existing.secretId, userId: actor.userId, spaceId: null },
      select: { ciphertext: true },
    });
    if (
      existing.secretId !== input.expectedSecret.id ||
      (current?.ciphertext ?? null) !== input.expectedSecret.ciphertext
    )
      throw new ORPCError("CONFLICT", { message: "Model credentials changed; retry." });
  }
  if (input.claimCliProfileId && !input.retireCliProfileId)
    await assertInboundCliReplacement(tx, actor.userId, existing?.id, input.provider);
  throwIfAborted(input.signal);
  const savedSecret = parseModelSecret(input.plaintext);
  const secret =
    "reuse" in stored
      ? stored
      : await tx.secret.create({
          data: {
            id: stored.id,
            userId: actor.userId,
            spaceId: null,
            kind: "model",
            modelDisplay: modelDisplay(savedSecret, stored.ciphertext),
            ciphertext: stored.ciphertext,
          },
        });
  throwIfAborted(input.signal);
  const credential = !existing
    ? await tx.userModelCredential.create({
        data: {
          userId: actor.userId,
          provider: input.provider,
          label: nextConnectionLabel(
            input.label?.trim() || input.provider,
            (
              await tx.userModelCredential.findMany({
                where: { userId: actor.userId },
                select: { label: true },
              })
            ).map((row) => row.label),
          ),
          secretId: secret.id,
          supportsImages: input.supportsImages ?? false,
        },
      })
    : await tx.userModelCredential.update({
        where: { id: existing.id },
        // A new key or sign-in keeps the connection's name.
        data: {
          secretId: secret.id,
          ...(input.supportsImages !== undefined ? { supportsImages: input.supportsImages } : {}),
        },
      });
  throwIfAborted(input.signal);
  // Connect and limit saves can still carry an effort chosen for the previous
  // model. Keep it only when this model supports it; otherwise clamp or clear.
  const thinkingLevel =
    input.thinkingLevel === undefined
      ? undefined
      : defaultModel
        ? clampCatalogThinkingLevel(input.thinkingLevel, allowedThinking)
        : null;
  const target = await modelRoleTarget(tx, actor, input.scope);
  const mainRole = await getModelRole(tx, target, "main");
  const runsMain = mainRole.primary?.credentialId === credential.id;
  const repairingDroppedCliMain = isRepairingDroppedCliMain(
    mainRole.primary,
    credential.id,
    savedSecret,
  );
  // Only an explicit main-model connect changes a role, unless refreshing a CLI connection
  // that already runs chat and whose previous model is no longer offered.
  const becomesMain =
    (input.makeDefault !== false || repairingDroppedCliMain) &&
    Boolean(defaultModel) &&
    (!input.keepExistingDefault || !mainRole.primary || repairingDroppedCliMain);
  // A main-model connect keeps the effort its model already had.
  let ownThinking = thinkingLevel ?? null;
  if (becomesMain) {
    const primary = {
      provider: input.provider,
      modelId: defaultModel!,
      thinkingLevel: thinkingLevel as ThinkingLevel | null | undefined,
      credentialId: credential.id,
    };
    await assertInboundMainModel(tx, target, primary);
    const saved = await writeModelRole(tx, target, "main", { primary });
    ownThinking = saved.primary?.thinkingLevel ?? null;
  }
  // The connection's own model; a save for another purpose keeps the one running chat.
  // For CLI reconnects that keep the active main model, still sync the preference so a retired
  // earlier model is never left stored on the connection.
  if (becomesMain || !runsMain) {
    await saveModelPreference(tx, actor, credential.id, defaultModel, ownThinking);
  } else if (savedSecret.kind === "cli" && mainRole.primary) {
    await saveModelPreference(
      tx,
      actor,
      credential.id,
      mainRole.primary.modelId,
      mainRole.primary.thinkingLevel ?? ownThinking,
    );
  }
  throwIfAborted(input.signal);
  if (existing && existing.secretId !== secret.id) {
    await deleteUnreferencedCredentialSecret(tx, {
      credentialKind: "model",
      credentialId: existing.id,
      secretId: existing.secretId,
    });
    throwIfAborted(input.signal);
  }
  return { ...credential, isDefault: becomesMain || runsMain, defaultModel };
}

export async function persistModelCredential(
  deps: RouterDeps,
  actor: Actor,
  input: ModelCredentialInput,
  codexCatalog: CodexLiveCatalog,
) {
  const prepared = await prepareModelCredential(deps, actor, input, codexCatalog);
  // Decrypt only the profiles needed for unbound pins before opening the transaction.
  // Recheck pins and their source ciphertext on every attempt, including after a retry.
  const snapshots = new Map<string, LoadedModelSecret>();
  const checkPins = (tx?: Prisma.TransactionClient) =>
    input.claimCliProfileId && input.credentialId
      ? assertReconnectModelPins(
          deps,
          actor,
          input,
          { id: input.credentialId, provider: input.provider },
          parseModelSecret(input.plaintext),
          prepared.defaultModel ?? "",
          tx,
          snapshots,
        )
      : undefined;
  const commit = async () => {
    throwIfAborted(input.signal);
    await checkPins();
    return withTransactionRetry(() =>
      deps.prisma.$transaction(
        async (tx) => {
          await checkPins(tx);
          const saved = await writeModelCredential(tx, actor, input, prepared);
          if (input.claimCliProfileId)
            await deps.jobs.cancelIn(
              tx,
              ownerCliCleanupJob(input.provider, actor.userId, input.claimCliProfileId).replaceKey,
            );
          if (input.retireCliProfileId)
            await deps.jobs.enqueueIn(
              tx,
              ownerCliCleanupJob(input.provider, actor.userId, input.retireCliProfileId),
            );
          const dto = modelCredentialDto(saved, input.plaintext);
          await input.completeCliSignIn?.(tx, dto);
          return dto;
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        },
      ),
    );
  };
  // A refused sign-in can leave a remote catalog even before the transaction starts.
  const result = input.claimCliProfileId
    ? await persistPreparedSecret(deps.prisma, deps.secrets, prepared.stored, commit)
    : await commit();
  // The transaction may already have claimed a personal sign-in and cancelled its cleanup.
  await bestEffort(
    "invalidate the saved model catalog",
    Promise.resolve().then(() =>
      (deps.providerCatalog ?? providerCatalogCache).invalidate(
        canonicalPiProviderId(input.provider),
      ),
    ),
  );
  releaseHeldModelRoutines(deps, actor);
  return result;
}

export function releaseHeldModelRoutines(deps: RouterDeps, actor: Actor) {
  // The connection is the account's, so the routines it held are released in every Space.
  // Not awaited: the save is done, and an account with many held routines must not wait on them.
  void bestEffort(
    "release routines held for a refused model account",
    runAsSystem("release routines held for a refused model account", () =>
      releaseRoutineBackoffs(
        { prisma: deps.prisma, jobs: deps.jobs, events: deps.events },
        actor.userId,
      ),
    ),
  );
}

/** One model's settings on one of the member's connections. */
export async function saveConnectionModelSettings(
  deps: RouterDeps,
  actor: Actor,
  input: ModelSettingsSave,
) {
  const credential = await deps.prisma.userModelCredential.findFirst({
    where: { id: input.credentialId, userId: actor.userId },
    include: { userPreferences: { where: { userId: actor.userId } } },
  });
  if (!credential) throw new ORPCError("NOT_FOUND", { message: "Connection not found" });
  const defaultModel = credential.userPreferences[0]?.modelId;
  const saved = await updateStoredModelSecret(
    deps.prisma,
    deps.secrets,
    actor,
    credential.secretId,
    (secret) => {
      if (secret.kind === "cli" && secret.profileId && Object.keys(input.settings).length)
        throw new ClientError("BAD_REQUEST", "This connection manages its own model settings.");
      if (input.settings.apiProtocol && secret.kind !== "openai_compatible")
        throw new ORPCError("BAD_REQUEST", {
          message: "Only OpenAI-compatible connections allow a protocol per model",
        });
      // Clearing a model's settings always works, even after the model left the connection.
      if (
        Object.keys(input.settings).length > 0 &&
        secret.kind === "openai_compatible" &&
        secret.enabledModelIds !== undefined &&
        !enabledOpenAiCompatibleModelIds(secret, defaultModel).includes(input.modelId)
      )
        throw new ORPCError("BAD_REQUEST", { message: "Unknown model for that connection" });
      const defaults = modelSettingsDefaults(
        credential.provider,
        catalogEntryFor(listPiCatalog(), credential.provider, input.modelId) ??
          liveCatalogEntry(credential.provider, input.modelId),
      );
      if (
        (input.settings.maxTokens !== undefined || input.settings.contextWindow !== undefined) &&
        !modelOutputLeavesInputRoom(
          input.settings.maxTokens ?? defaults.maxTokens,
          input.settings.contextWindow ?? defaults.contextWindow,
        )
      )
        throw new ORPCError("BAD_REQUEST", {
          message: "Maximum output tokens must be below the context limit.",
        });
      const next = withModelSettings(secret, input.modelId, input.settings);
      const count = (value: typeof secret) => Object.keys(value.models ?? {}).length;
      if (count(next) > MAX_MODEL_SETTINGS_PER_CONNECTION && count(next) > count(secret))
        throw new ORPCError("BAD_REQUEST", {
          message: "Too many models on this connection have their own settings",
        });
      return next;
    },
  );
  if (!saved) throw new ORPCError("NOT_FOUND", { message: "Connection not found" });
}

/** Keep settings and their source together so a reconnect cannot overwrite a newer save. */
export async function prepareModelReconnectSettings(
  deps: RouterDeps,
  actor: Actor,
  credential: { secretId: string } | null,
) {
  if (!credential) return { settings: {}, expectedSecret: undefined, oldProfileId: undefined };
  const row = await deps.prisma.secret.findFirst({
    where: { id: credential.secretId, userId: actor.userId, spaceId: null },
    select: { ciphertext: true },
  });
  let settings: ReturnType<typeof keptModelSettings> &
    Pick<
      Extract<ReturnType<typeof parseModelSecret>, { kind: "cli" }>,
      "contextWindow" | "cacheCapabilities"
    > = {};
  let oldProfileId: string | undefined;
  if (row) {
    try {
      const previous = parseModelSecret(
        await readModelCredential(deps.secrets, row.ciphertext, credential.secretId, "connection"),
      );
      settings = keptModelSettings(previous);
      if (previous.kind === "cli") {
        oldProfileId = previous.profileId;
        if (previous.contextWindow !== undefined) settings.contextWindow = previous.contextWindow;
        if (previous.cacheCapabilities !== undefined)
          settings.cacheCapabilities = previous.cacheCapabilities;
      }
    } catch (error) {
      // An outage must not replace settings it could not read; a corrupt copy has none to keep.
      if (error instanceof SecretStoreUnavailableError) throw error;
    }
  }
  return {
    settings,
    oldProfileId: oldProfileId ?? profileFromRecordId(credential.secretId),
    expectedSecret: { id: credential.secretId, ciphertext: row?.ciphertext ?? null },
  };
}

/** The key and headers a saved connection holds, which a request that leaves them out reuses. */
function savedConnectionCredentials(plaintext: string): ConnectionCredentials {
  try {
    const saved = parseModelSecret(plaintext);
    if (saved.kind === "api_key") return { apiKey: saved.key };
    if (saved.kind === "openai_compatible") return saved;
  } catch {
    // A corrupt saved secret is never sent.
  }
  return {};
}

export function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason ?? new Error("Request cancelled");
}

export function probedThinkingLevels(models: { id: string; thinkingLevels?: ThinkingLevel[] }[]) {
  return Object.fromEntries(
    models.flatMap(({ id, thinkingLevels }) =>
      thinkingLevels === undefined ? [] : [[id, thinkingLevels] as const],
    ),
  );
}

export function createModelConnector(deps: RouterDeps, codexCatalog: CodexLiveCatalog) {
  const verifyModelConnection = async (
    actor: Actor,
    input: ModelConnectInput,
    signal: AbortSignal | undefined,
    owner: "personal" | "organization" = "personal",
  ) => {
    // Before the submitted endpoint is contacted, not after: a blocked provider is not
    // probed, and its refusal is not replaced by whatever the probe would have said.
    assertModelProviderAllowed(input.provider);
    // Refused before the checks below, whose catch would turn it into a code-less error.
    dataRetentionForConnect(input);
    daybreakForConnect(input);
    // Organization setup verifies only the submitted key, never a personal connection.
    const credential =
      owner === "organization"
        ? null
        : await modelConnectionTarget(deps, actor, input.provider, input.credentialId);
    const cliInfo = connectablePersonalCli(input.provider);
    if (input.cli === true && !cliInfo) {
      throw new ORPCError("BAD_REQUEST", {
        message: "This provider does not support local CLI connections.",
      });
    }
    if (cliInfo && input.cli !== true && !credential) {
      throw new ORPCError("BAD_REQUEST", {
        message: "This provider connects through the local CLI.",
      });
    }
    let plaintext: string;
    let resolvedModelId = input.modelId;
    let resolvedLabel = input.label;
    let expectedSecret: ModelCredentialInput["expectedSecret"];
    // What the request carries, then the saved key and headers it may reuse, once they are read.
    const attempted: ConnectionCredentials[] = [input];
    try {
      let previousPlaintext: string | undefined;
      let omitVisionModelIds = false;
      if (credential) {
        const secret = await deps.prisma.secret.findFirst({
          where: { id: credential.secretId, userId: actor.userId, spaceId: null },
          select: { ciphertext: true },
        });
        expectedSecret = { id: credential.secretId, ciphertext: secret?.ciphertext ?? null };
        if (secret) {
          try {
            previousPlaintext = await readModelCredential(
              deps.secrets,
              secret.ciphertext,
              credential.secretId,
              "connection",
            );
            attempted.push(savedConnectionCredentials(previousPlaintext));
          } catch (error) {
            // Explicit key replacement must still succeed when the prior ciphertext is
            // unreadable. Omitting visionModelIds keeps a partial one-model list from
            // wiping other enabled models.
            if (cliInfo && error instanceof SecretStoreUnavailableError) throw error;
            if (!cliInfo && input.apiKey === undefined) throw error;
            if (input.provider === OPENAI_COMPATIBLE_PROVIDER_ID) {
              omitVisionModelIds = true;
            }
          }
        }
      }
      const options = { omitVisionModelIds, allowPrivateEndpoint: mayUsePrivateEndpoint(deps) };
      if (cliInfo) {
        const signInAgain = "Sign in again to refresh the models on your CLI account.";
        const previous = previousPlaintext ? parseModelSecret(previousPlaintext) : undefined;
        // Only a new connection or a verified host login may probe the server account.
        if (credential && previous?.kind !== "cli")
          throw new ClientError("BAD_REQUEST", signInAgain);
        const storedProfile = previous?.kind === "cli" && previous.profileId ? previous : undefined;
        if (
          storedProfile &&
          (input.maxTokens !== undefined ||
            input.contextWindow !== undefined ||
            input.cacheCapabilities !== undefined)
        )
          throw new ClientError("BAD_REQUEST", "This connection manages its own model settings.");
        const probed = storedProfile
          ? undefined
          : await probePersonalCliModels(
              input.provider,
              {
                prisma: deps.prisma,
                billingEnabled: deps.billing?.modelCreditsEnabled,
                ...deps.personalCli,
              },
              signal,
            );
        const offeredIds =
          probed?.models.map((model) => model.id) ?? storedProfile?.enabledModelIds ?? [];
        if (!offeredIds.length) throw new ClientError("BAD_REQUEST", signInAgain);
        const requested = usableModelId(input.modelId);
        if (requested && !offeredIds.includes(requested)) {
          throw new ConnectionSetupError(
            `${cliInfo.descriptor.label} on this server has no model "${requested}".`,
          );
        }
        resolvedModelId = requested ?? probed?.defaultModelId ?? offeredIds[0];
        resolvedLabel = input.label ?? cliInfo.connection.displayName;
        const cliModelThinkingLevels = probed ? probedThinkingLevels(probed.models) : undefined;
        plaintext = buildModelConnectPlaintext(
          {
            ...input,
            cli: true,
            modelId: resolvedModelId,
            enabledModelIds: offeredIds,
          },
          previousPlaintext,
          { ...options, cliModelThinkingLevels },
        );
      } else {
        plaintext = buildModelConnectPlaintext(input, previousPlaintext, options);
      }
      if (input.provider === OPENAI_COMPATIBLE_PROVIDER_ID) {
        const saved = parseModelSecret(plaintext);
        if (saved.kind === "openai_compatible") {
          await verifyOpenAiCompatibleApiKey(saved, deps.modelConnectionFetch, signal);
          const preset = compatibleEndpointPreset(saved.baseUrl);
          // Without an answer, the connection keeps what the list said before.
          const listedModels = await bestEffort(
            "read the model list's details",
            probeOpenAiCompatibleModelDetails(
              saved,
              preset ? deps.modelConnectionFetch : undefined,
              signal,
              { allowPrivate: options.allowPrivateEndpoint, catalogProbe: preset !== undefined },
            ).catch((error) => {
              if (isAbortError(error)) throw error;
              throw new Error(modelConnectionErrorMessage(error, "Could not list models", saved));
            }),
          );
          if (listedModels)
            plaintext = buildModelConnectPlaintext(input, previousPlaintext, {
              ...options,
              listedModels,
            });
        }
      }
      const saved = parseModelSecret(plaintext);
      const replacingKey = Boolean(input.apiKey?.trim());
      // A replacement key must still repair a decryptable but malformed saved secret.
      const previous =
        !replacingKey && previousPlaintext ? parseModelSecret(previousPlaintext) : undefined;
      const routingChanged =
        saved.kind === "api_key" &&
        (saved.projectId !== (previous?.kind === "api_key" ? previous.projectId : undefined) ||
          saved.region !== (previous?.kind === "api_key" ? previous.region : undefined));
      if (replacingKey || routingChanged) {
        await verifyCatalogProviderApiKey(
          {
            provider: input.provider,
            apiKey: saved.kind === "api_key" ? saved.key : (input.apiKey ?? ""),
          },
          deps.modelConnectionFetch,
          signal,
        );
        const modelId =
          usableModelId(input.modelId) ?? defaultCatalogModelId(input.provider, plaintext);
        if (saved.kind === "api_key" && modelId && deps.modelConnectionCheck) {
          await deps.modelConnectionCheck(
            {
              provider: input.provider,
              id: modelId,
              apiKey: saved.key,
              accountId: saved.accountId,
              gatewayId: saved.gatewayId,
              projectId: saved.projectId,
              region: saved.region,
              maxTokens: saved.maxTokens,
            },
            { fetch: deps.modelConnectionFetch, signal },
          );
        }
      }
    } catch (error) {
      if (cliInfo && error instanceof ClientError) throw error;
      if (error instanceof SecretStoreUnavailableError)
        throw new ClientError("SERVICE_UNAVAILABLE", "Service Unavailable", undefined, {
          cause: error,
        });
      throw modelConnectionRefusal(error, ...attempted);
    }
    if (input.provider === OPENAI_COMPATIBLE_PROVIDER_ID || cliInfo) {
      // Known race: this runs before persistModelCredential's transaction, so a pin saved in
      // between can fall outside the stored list and fail at run time. Concurrent saves of
      // the same connection are rejected when their source secret changes.
      const saved = parseModelSecret(plaintext);
      if (credential) {
        await assertReconnectModelPins(
          deps,
          actor,
          input,
          credential,
          saved,
          resolvedModelId ?? "",
        );
      }
    }
    return {
      plaintext,
      credential,
      expectedSecret,
      modelId: resolvedModelId,
      label: resolvedLabel,
    };
  };
  const connectModelCredential = async (
    actor: Actor,
    input: ModelConnectInput,
    signal: AbortSignal | undefined,
  ) => {
    const { plaintext, credential, expectedSecret, modelId, label } = await verifyModelConnection(
      actor,
      input,
      signal,
    );
    return persistModelCredential(
      deps,
      actor,
      {
        provider: input.provider,
        credentialId: credential?.id ?? null,
        plaintext,
        expectedSecret,
        label,
        modelId,
        // Compatible connections choose effort per model, even when older clients send one here.
        thinkingLevel:
          input.provider === OPENAI_COMPATIBLE_PROVIDER_ID ? undefined : input.thinkingLevel,
        makeDefault: input.makeDefault,
        scope: input.scope,
        supportsImages: input.supportsImages,
        signal,
      },
      codexCatalog,
    );
  };
  return { verifyModelConnection, connectModelCredential };
}

/** Check personal funding pins and record cleanup in the same serializable delete. */
export async function prepareCliDisconnect(
  deps: RouterDeps,
  tx: Prisma.TransactionClient,
  actor: Actor,
  provider: string,
  existing: { id: string; secretId: string; updatedAt: Date }[],
) {
  const retained = new Set<string>();
  // A disconnected volume does not turn a previously saved profile into a host login.
  if (!connectablePersonalCli(provider)?.descriptor.forOwnerHome) return { jobs: [], retained };
  const secrets = await tx.secret.findMany({
    where: { userId: actor.userId, spaceId: null, id: { in: existing.map((row) => row.secretId) } },
    select: { id: true, ciphertext: true },
  });
  const bySecret = new Map(secrets.map((row) => [row.id, row.ciphertext]));
  const personalIds: string[] = [];
  const jobs = [];
  for (const { id, secretId } of existing) {
    const profileId = await savedCliProfileId(deps.secrets, bySecret.get(secretId), secretId);
    if (profileId === null) continue;
    personalIds.push(id);
    if (profileId) jobs.push(ownerCliCleanupJob(provider, actor.userId, profileId));
  }
  if (!personalIds.length) return { jobs: [], retained };
  // ON DELETE SET NULL would turn an explicit funding choice into automatic selection.
  const member = { userId: actor.userId };
  const pins = await runAsSystemInTransaction(
    tx,
    "check personal model pins across the member's Spaces",
    () =>
      tx.bot.findMany({
        where: { modelCredentialId: { in: personalIds }, space: { memberships: { some: member } } },
        select: {
          name: true,
          archivedAt: true,
          modelCredentialId: true,
          userId: true,
          conversationMode: true,
          access: true,
          spaceRole: true,
          members: { where: member, select: { role: true } },
          space: { select: { memberships: { where: member, select: { role: true } } } },
        },
        orderBy: [{ archivedAt: { sort: "asc", nulls: "first" } }, { id: "asc" }],
      }),
  );
  for (const pin of pins) {
    const owner = isOwnerRole(pin.space.memberships[0]?.role ?? "");
    if (!canEditBotRecord(pin, actor.userId, owner, pin.members[0]?.role)) {
      if (pin.modelCredentialId) retained.add(pin.modelCredentialId);
      continue;
    }
    if (pin.archivedAt)
      throw new ClientError(
        "CONFLICT",
        `Restore ${pin.name} and choose another model connection before disconnecting.`,
      );
    throw new ClientError(
      "CONFLICT",
      `Choose another model connection for ${pin.name} before disconnecting.`,
    );
  }
  // Revoke the login even when only another editor can remove its pin.
  for (const { id, secretId, updatedAt } of existing) {
    if (!retained.has(id)) continue;
    await tx.userModelCredential.update({
      where: { id, userId: actor.userId, secretId },
      data: { secretId: revokedCliSecretId(id), updatedAt },
    });
  }
  for (const job of jobs) await deps.jobs.enqueueIn(tx, job);
  return { jobs, retained };
}
