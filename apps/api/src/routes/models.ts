import { ORPCError } from "@orpc/server";
import { isSignInRetryRequest, isTransientModelError } from "@rakazo/adapter-kit";
import type { CatalogReads, PiOAuthPersist } from "@rakazo/adapters";
import {
  assertInboundDisconnect,
  assertInboundMainModel,
  assertModelProviderAllowed,
  assertPersonalCliAvailable,
  compatibleEndpointPreset,
  connectablePersonalCli,
  finishOwnerCliCleanup,
  hasOwnerCliProfiles,
  listModelCredentials,
  listPiCatalog,
  ModelSignInError,
  mediaModelsView,
  oauthCredentialEmail,
  oauthSignInExpiresAt,
  ownerCliCleanupJob,
  prepareStoredModelAuth,
  probeCatalogProviderModels,
  probeOpenAiCompatibleModels,
  probePersonalCliModels,
  providerCatalogCache,
  readModelCredential,
  selectDefaultCredentialId,
  serializeModelSecret,
  setMediaModel,
  signInOwnerCli,
  storedOpenAiCompatibleProbeHeaders,
  storedOpenAiCompatibleProbeKey,
  subscriptionSignInChoice,
  UNAVAILABLE_MODEL_FOR_AUTH_MESSAGE,
} from "@rakazo/adapters";
import type { Actor, ModelCredential, ThinkingLevel } from "@rakazo/contracts";
import {
  backupChoiceKey,
  canonicalPiProviderId,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  usableModelId,
} from "@rakazo/contracts";
import { ClientError, clampCatalogThinkingLevel } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  accountPreferencesChangesScope,
  appliedModelRole,
  defaultModelCredentialCandidates,
  deleteUnreferencedCredentialSecret,
  deploymentModelChangesScope,
  findModelCredential,
  lockValidatedCliConnection,
  modelCredentialProviderFilter,
  modelRoleTarget,
  Prisma,
  runAsSystemInTransaction,
  saveModelPreference,
  updateModelRole,
  withTransactionRetry,
  writeModelRole,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { markExpectedFailure } from "@rakazo/logging/hono";
import {
  assertCompatibleDefaultChange,
  disconnectedModelChoices,
  modelDisconnectPreview,
} from "../bots/model-pins.js";
import { mayUsePrivateEndpoint } from "../integrations/mcp-servers.js";
import {
  getDeploymentModelSettings,
  updateDeploymentModelSettings,
} from "../models/deployment-model-settings.js";
import {
  recordSignInStep,
  rememberFailedSignIn,
  signInDurationMs,
  signInFlow,
  signInRecorder,
  startModelConnect,
} from "../models/model-connect-analytics.js";
import { probeRefusal, secretStoreOutage } from "../models/model-connection-errors.js";
import {
  modelConnectionTarget,
  persistModelCredential,
  prepareAllowedThinkingLevels,
  prepareCliDisconnect,
  prepareModelReconnectSettings,
  requirePersonalModels,
  saveConnectionModelSettings,
  throwIfAborted,
} from "../models/model-credentials.js";
import { cliCatalog, refreshCliModels } from "../models/refresh-cli-models.js";
import type { RouterContext } from "./context.js";
import { organizationModelConnectionRoutes } from "./organization-model-connections.js";

export function modelsRoutes(ctx: RouterContext) {
  const {
    deps,
    codexCatalog,
    connectModelCredential,
    refreshExpiredCredential,
    chatCatalog,
    withServingConnections,
    deploymentDefault,
    withImageInput,
    modelRoleCatalog,
    authed,
  } = ctx;
  const publishPreferences = (userId: string) =>
    deps.events?.publishSpaceChange?.(accountPreferencesChangesScope(userId), "preferences");
  const signalConnectionChange = (userId: string) =>
    bestEffort(
      "signal a model connection change",
      Promise.resolve().then(() => publishPreferences(userId)),
    );
  const validateRoleChoices: RouterContext["validateRoleChoices"] = (...args) =>
    ctx.validateRoleChoices(...args).catch((error: unknown) => {
      throw secretStoreOutage(error);
    });
  const saveSignIn =
    (actor: Actor): PiOAuthPersist<ModelCredential> =>
    async (login) => {
      try {
        const record = signInRecorder(deps.analytics, actor.userId, login.measure);
        const target = await modelConnectionTarget(deps, actor, login.provider, login.credentialId);
        const retained = await prepareModelReconnectSettings(deps, actor, target);
        const choice = target
          ? { modelId: login.modelId, thinkingLevel: login.thinkingLevel }
          : subscriptionSignInChoice(login.provider, login.modelId, login.thinkingLevel);
        const signInExpiresAt = oauthSignInExpiresAt(login.credential);
        const saved = await persistModelCredential(
          deps,
          actor,
          {
            provider: login.provider,
            credentialId: target?.id ?? null,
            plaintext: serializeModelSecret({
              kind: "oauth",
              credential: login.credential,
              ...(signInExpiresAt !== undefined ? { signInExpiresAt } : {}),
              ...retained.settings,
            }),
            expectedSecret: retained.expectedSecret,
            // A second account is told apart by the email it signed in with.
            label:
              oauthCredentialEmail(login.credential) ??
              login.label ??
              listPiCatalog().find((entry) => entry.provider === login.provider)?.providerName,
            modelId: choice.modelId,
            thinkingLevel: choice.thinkingLevel,
            makeDefault: login.makeDefault,
            scope: login.settingsScope,
            signal: login.signal,
          },
          codexCatalog,
        );
        record(login.provider, {
          name: "model_connected",
          ...(login.mode ? { flow: signInFlow(login.mode) } : {}),
          ...(login.startedAt ? { durationMs: signInDurationMs(login.startedAt) } : {}),
        });
        // The app that began the sign-in may have left; its screens read the connection again.
        await signalConnectionChange(actor.userId);
        return saved;
      } catch (error) {
        // The member is told why a save was refused; anything else is reported generically.
        if (error instanceof ORPCError || error instanceof ClientError)
          throw new ModelSignInError(error.message);
        throw error;
      }
    };
  return {
    models: {
      organizationConnections: organizationModelConnectionRoutes(ctx),
      list: authed.models.list.handler(async ({ context }) =>
        withServingConnections(
          context.actor,
          await chatCatalog(context.actor, "display"),
          "display",
        ),
      ),
      credentials: authed.models.credentials.handler(async ({ context }) => {
        try {
          return await listModelCredentials(
            { prisma: deps.prisma, secretStore: deps.secrets, codexCatalog },
            context.actor,
            { showMainModel: true },
          );
        } catch (error) {
          throw secretStoreOutage(error);
        }
      }),
      forRole: authed.models.forRole.handler(async ({ context, input }) =>
        modelRoleCatalog(context.actor, input.role, "display"),
      ),
      role: authed.models.role.handler(async ({ context, input }) => {
        if (input.expectedUserId && input.expectedUserId !== context.actor.userId)
          throw new ORPCError("FORBIDDEN");
        const { actor } = context;
        const { role, scope } = input;
        const [settings, deployment] = await Promise.all([
          appliedModelRole(deps.prisma, actor, role, scope),
          deploymentDefault(actor, role, scope),
        ]);
        return withImageInput(actor, role, { ...settings, ...deployment });
      }),
      setRole: authed.models.setRole.handler(async ({ context, input }) => {
        if (input.expectedUserId && input.expectedUserId !== context.actor.userId)
          throw new ORPCError("FORBIDDEN");
        const { role, primary, backups, scope } = input;
        const reads: CatalogReads = new Map();
        const validatedCli =
          primary && (await validateRoleChoices(context.actor, role, [primary], reads));
        if (backups?.length) {
          await validateRoleChoices(context.actor, role, backups, reads, { allowCli: false });
        }
        const deployment = await deploymentDefault(context.actor, role, scope);
        const settings = await updateModelRole(
          deps.prisma,
          {
            userId: context.actor.userId,
            spaceId: context.actor.spaceId,
            scope,
            requireActiveOverride: input.requireActiveOverride,
          },
          role,
          { primary, backups },
          async (tx, target, choice) => {
            await assertInboundMainModel(tx, target, choice, true);
            if (validatedCli) await lockValidatedCliConnection(tx, validatedCli);
          },
        );
        // The save may have replaced this Space's organization model.
        if (role === "main" && primary !== undefined)
          await publishPreferences(context.actor.userId);
        return withImageInput(context.actor, role, { ...settings, ...deployment }, reads);
      }),
      replaceFallback: authed.models.replaceFallback.handler(async ({ context, input }) => {
        const { actor } = context;
        if (input.expectedUserId && input.expectedUserId !== actor.userId)
          throw new ORPCError("FORBIDDEN");
        const { role, scope, key, choice } = input;
        await validateRoleChoices(actor, role, [choice], undefined, { allowCli: false });
        await updateModelRole(
          deps.prisma,
          {
            userId: actor.userId,
            spaceId: actor.spaceId,
            scope,
            requireActiveOverride: input.requireActiveOverride,
          },
          role,
          { replaceFallback: { key, choice } },
        );
        await publishPreferences(actor.userId);
        return { ok: true as const };
      }),
      media: authed.models.media.handler(async ({ context, input }) => {
        if (input.expectedUserId && input.expectedUserId !== context.actor.userId)
          throw new ORPCError("FORBIDDEN");
        const target = await modelRoleTarget(deps.prisma, context.actor, input.scope);
        return mediaModelsView(deps.prisma, target);
      }),
      setMedia: authed.models.setMedia.handler(async ({ context, input }) => {
        if (input.expectedUserId && input.expectedUserId !== context.actor.userId)
          throw new ORPCError("FORBIDDEN");
        const { actor } = context;
        const { role, credentialId, modelId, scope } = input;
        await setMediaModel(
          deps.prisma,
          {
            userId: actor.userId,
            spaceId: actor.spaceId,
            scope,
            requireActiveOverride: input.requireActiveOverride,
          },
          role,
          credentialId && modelId ? { credentialId, modelId } : null,
        );
        await deps.events?.publishSpaceChange?.(
          accountPreferencesChangesScope(actor.userId),
          "preferences",
        );
        return mediaModelsView(deps.prisma, await modelRoleTarget(deps.prisma, actor, scope));
      }),
      backups: authed.models.backups.handler(async ({ context }) =>
        (await appliedModelRole(deps.prisma, context.actor, "main")).backups.map(
          ({ provider, modelId, credentialId, creditOfferingId }) => ({
            provider,
            modelId,
            ...(credentialId ? { credentialId } : {}),
            ...(creditOfferingId ? { creditOfferingId } : {}),
          }),
        ),
      ),
      setBackups: authed.models.setBackups.handler(async ({ context, input }) => {
        const previous = (await appliedModelRole(deps.prisma, context.actor, "main")).backups;
        const backups = input.map((choice) => {
          if (choice.credentialId || choice.creditOfferingId) return choice;
          const matches = previous.filter(
            (saved) => backupChoiceKey(saved) === backupChoiceKey(choice),
          );
          if (matches.length > 1)
            throw new ClientError("CONFLICT", "Choose one funding connection");
          const saved = matches[0];
          return {
            ...choice,
            ...(saved?.credentialId ? { credentialId: saved.credentialId } : {}),
            ...(saved?.creditOfferingId ? { creditOfferingId: saved.creditOfferingId } : {}),
          };
        });
        await validateRoleChoices(context.actor, "main", backups, undefined, { allowCli: false });
        await updateModelRole(
          deps.prisma,
          { userId: context.actor.userId, spaceId: context.actor.spaceId },
          "main",
          { backups },
        );
        await publishPreferences(context.actor.userId);
        return { ok: true as const };
      }),
      connect: authed.models.connect.handler(async ({ context, input }) => {
        const { record } = await startModelConnect(deps, context.actor, "api_key", input.provider, {
          surface: input.surface,
          appVersion: input.appVersion,
        });
        try {
          const saved = await connectModelCredential(context.actor, input, context.signal);
          record(input.provider, { name: "model_connected" });
          await bestEffort(
            "signal a saved model connection",
            publishPreferences(context.actor.userId),
          );
          return saved;
        } catch (error) {
          await record(input.provider, { name: "model_connect_failed", error });
          throw error;
        }
      }),
      probeOpenAiCompatible: authed.models.probeOpenAiCompatible.handler(
        async ({ context, input }) => {
          await requirePersonalModels(deps, context.actor);
          assertModelProviderAllowed(OPENAI_COMPATIBLE_PROVIDER_ID);
          const preset = compatibleEndpointPreset(input.baseUrl);
          let apiKey = input.apiKey;
          let headers = input.headers;
          if (!preset?.publicModels && (!apiKey?.trim() || headers === undefined)) {
            try {
              const preferred = await findModelCredential(
                deps.prisma,
                context.actor,
                OPENAI_COMPATIBLE_PROVIDER_ID,
              );
              const credentials = await deps.prisma.userModelCredential.findMany({
                where: { userId: context.actor.userId, provider: OPENAI_COMPATIBLE_PROVIDER_ID },
                orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
              });
              const candidates = input.credentialId
                ? credentials.filter((credential) => credential.id === input.credentialId)
                : preferred
                  ? [
                      preferred,
                      ...credentials.filter((credential) => credential.id !== preferred.id),
                    ]
                  : credentials;
              const secrets = await deps.prisma.secret.findMany({
                where: {
                  id: { in: candidates.map((credential) => credential.secretId) },
                  userId: context.actor.userId,
                  spaceId: null,
                },
                select: { id: true, ciphertext: true },
              });
              const ciphertexts = new Map(secrets.map((secret) => [secret.id, secret.ciphertext]));
              for (const credential of candidates) {
                const ciphertext = ciphertexts.get(credential.secretId);
                if (!ciphertext) continue;
                try {
                  const plaintext = await readModelCredential(
                    deps.secrets,
                    ciphertext,
                    credential.secretId,
                    "probe",
                  );
                  const savedKey = storedOpenAiCompatibleProbeKey(input.baseUrl, plaintext);
                  const savedHeaders = storedOpenAiCompatibleProbeHeaders(input.baseUrl, plaintext);
                  if (!savedKey && savedHeaders === undefined) continue;
                  // A saved key and its routing headers are one credential. Explicit
                  // replacements may override either field, but never borrow from another row.
                  if (!apiKey?.trim()) apiKey = savedKey;
                  headers ??= savedHeaders;
                  break;
                } catch {
                  // An unreadable secret must not prevent trying the remaining credentials.
                }
              }
            } catch {
              // An unavailable saved key must not prevent a keyless probe.
            }
          }
          try {
            const modelLabels: Record<string, string> = Object.create(null);
            const models = await probeOpenAiCompatibleModels(
              { ...input, apiKey, headers },
              preset ? deps.modelConnectionFetch : undefined,
              context.signal,
              {
                allowPrivate: mayUsePrivateEndpoint(deps),
                catalogProbe: preset !== undefined,
                onLabel: (id, name) => {
                  modelLabels[id] = name;
                },
              },
            );
            return Object.keys(modelLabels).length ? { models, modelLabels } : { models };
          } catch (error) {
            throw probeRefusal(error, { apiKey, headers });
          }
        },
      ),
      probeCatalog: authed.models.probeCatalog.handler(async ({ context, input }) => {
        await requirePersonalModels(deps, context.actor);
        assertModelProviderAllowed(input.provider);
        try {
          const models = await probeCatalogProviderModels(
            { provider: input.provider, apiKey: input.apiKey },
            deps.modelConnectionFetch,
            context.signal,
          );
          return { models };
        } catch (error) {
          throw probeRefusal(error, input);
        }
      }),
      refreshCliModels: authed.models.refreshCliModels.handler(async ({ context, input }) => {
        try {
          return await refreshCliModels(deps, context.actor, input, context.signal);
        } catch (error) {
          throw secretStoreOutage(error);
        }
      }),
      probeCli: authed.models.probeCli.handler(async ({ context, input }) => {
        await requirePersonalModels(deps, context.actor);
        try {
          return await probePersonalCliModels(
            input.provider,
            {
              prisma: deps.prisma,
              billingEnabled: deps.billing?.modelCreditsEnabled,
              ...deps.personalCli,
            },
            context.signal,
          );
        } catch (error) {
          throw probeRefusal(error, {});
        }
      }),
      beginOAuth: authed.models.beginOAuth.handler(async ({ context, input }) => {
        assertModelProviderAllowed(input.provider);
        // An older app's sign-in renews the provider's newest connection, bound now so a
        // disconnect of that connection retires it and it never lands on another one.
        const target = await modelConnectionTarget(
          deps,
          context.actor,
          input.provider,
          input.credentialId,
        );
        const { record, measure } = await startModelConnect(
          deps,
          context.actor,
          "oauth",
          input.provider,
          { surface: input.surface, appVersion: input.appVersion },
        );
        const startedAt = new Date();
        return deps.oauthLogins
          .begin({
            userId: context.actor.userId,
            spaceId: context.actor.spaceId,
            provider: input.provider,
            credentialId: target?.id ?? null,
            modelId: input.modelId,
            thinkingLevel: input.thinkingLevel,
            makeDefault: input.makeDefault,
            settingsScope: input.scope,
            label: input.label,
            codePage: input.codePage,
            measure,
            signal: context.signal,
            ...(hasOwnerCliProfiles(input.provider)
              ? {
                  cliLogin: async (
                    authorize: (url: string) => Promise<string>,
                    signal: AbortSignal,
                  ) => {
                    const actor = context.actor;
                    const login = await signInOwnerCli(
                      input.provider,
                      actor.userId,
                      {
                        prisma: deps.prisma,
                        jobs: deps.jobs,
                        billingEnabled: deps.billing?.modelCreditsEnabled,
                      },
                      authorize,
                      signal,
                    );
                    signal.throwIfAborted();
                    const catalog = cliCatalog(login);
                    const ids = catalog.enabledModelIds;
                    return async (completeCliSignIn) => {
                      login.claim();
                      let saved: ModelCredential;
                      let oldProfileId: string | undefined;
                      try {
                        assertModelProviderAllowed(input.provider);
                        const current = await modelConnectionTarget(
                          deps,
                          actor,
                          input.provider,
                          target?.id ?? null,
                        );
                        // A sign-in in another Space replaces the connection's secret ID.
                        if (current?.secretId !== target?.secretId)
                          throw new ModelSignInError("Model credentials changed; retry.");
                        const retained = await prepareModelReconnectSettings(deps, actor, current);
                        const preference =
                          current &&
                          (await deps.prisma.userModelPreference.findUnique({
                            where: {
                              userId_credentialId: {
                                userId: actor.userId,
                                credentialId: current.id,
                              },
                            },
                            select: { modelId: true },
                          }));
                        const modelId =
                          [input.modelId, preference?.modelId, login.defaultModelId].find(
                            (id): id is string => !!id && ids.includes(id),
                          ) ?? ids[0];
                        const cli = connectablePersonalCli(input.provider);
                        const secret = {
                          kind: "cli" as const,
                          profileId: login.profileId,
                          ...catalog,
                          ...retained.settings,
                        };
                        oldProfileId = retained.oldProfileId;
                        await login.verifyProfile();
                        saved = await persistModelCredential(
                          deps,
                          actor,
                          {
                            provider: input.provider,
                            credentialId: target?.id ?? null,
                            expectedSecret: retained.expectedSecret,
                            retireCliProfileId: oldProfileId,
                            plaintext: serializeModelSecret(secret),
                            claimCliProfileId: login.profileId,
                            completeCliSignIn,
                            modelId,
                            thinkingLevel: input.thinkingLevel,
                            label: input.label ?? cli?.connection.displayName,
                            supportsImages: cli?.descriptor.acceptsImages,
                            makeDefault: input.makeDefault,
                            scope: input.scope,
                            signal,
                          },
                          codexCatalog,
                        );
                      } catch (error) {
                        await login.discard();
                        if (
                          (error instanceof ORPCError || error instanceof ClientError) &&
                          (error.code === "BAD_REQUEST" || error.code === "CONFLICT")
                        )
                          throw new ModelSignInError(error.message);
                        throw error;
                      }
                      // Only a failed save can discard the new profile. Notifications and
                      // retiring the previous generation cannot undo a connected outcome.
                      await signalConnectionChange(actor.userId);
                      if (oldProfileId)
                        await bestEffort(
                          "remove replaced CLI profile",
                          finishOwnerCliCleanup(
                            deps.jobs,
                            ownerCliCleanupJob(input.provider, actor.userId, oldProfileId),
                          ),
                        );
                      await bestEffort(
                        "record a saved CLI connection",
                        Promise.resolve().then(() =>
                          record(input.provider, {
                            name: "model_connected",
                            flow: signInFlow("auth-url"),
                            durationMs: signInDurationMs(startedAt),
                          }),
                        ),
                      );
                      return saved;
                    };
                  },
                }
              : {}),
            persist: saveSignIn(context.actor),
          })
          .then((started) => {
            recordSignInStep(
              deps.analytics,
              {
                userId: context.actor.userId,
                provider: input.provider,
                mode: started.mode,
                startedAt,
                measure,
              },
              "code_issued",
            );
            return started;
          })
          .catch(async (error: unknown) => {
            await record(input.provider, { name: "model_connect_failed", error });
            // The provider's sign-in service is down or overloaded; the user tries again later.
            if (isTransientModelError(error) || isSignInRetryRequest(error)) {
              getLogger().warn("rpc models/beginOAuth provider unavailable", {
                reason: error instanceof Error ? error.message : String(error),
              });
              markExpectedFailure();
              throw new ClientError("SERVICE_UNAVAILABLE", "Service Unavailable", undefined, {
                cause: error,
              });
            }
            throw error;
          });
      }),
      submitOAuthCode: authed.models.submitOAuthCode.handler(async ({ context, input }) => {
        return deps.oauthLogins
          .submit(input.loginId, context.actor, input.code, saveSignIn(context.actor))
          .catch((error: unknown) => {
            if (error instanceof ModelSignInError)
              throw new ClientError("BAD_REQUEST", error.message);
            throw error;
          });
      }),
      completeOAuth: authed.models.completeOAuth.handler(async ({ context, input }) => {
        const result = await deps.oauthLogins.complete(input.loginId, context.actor);
        // The sign-in already reported how it ended, as model_connect_ended.
        if (result.status === "error") {
          await rememberFailedSignIn(deps, context.actor, result);
          return { status: "error" as const, error: result.error };
        }
        return result.status === "connected" ? { status: "ready" as const } : result;
      }),
      finishOAuth: authed.models.finishOAuth.handler(async ({ context, input }) => {
        throwIfAborted(context.signal);
        const result = await deps.oauthLogins.finish(input.loginId, context.actor);
        if (result.status === "pending") {
          throw new ORPCError("CONFLICT", { message: "Sign-in has not finished yet." });
        }
        if (result.status === "error") {
          await rememberFailedSignIn(deps, context.actor, result);
          throw new ORPCError("NOT_FOUND", { message: result.error });
        }
        // The save already counted the connection.
        return result.value;
      }),
      cancelOAuth: authed.models.cancelOAuth.handler(async ({ context, input }) => {
        await deps.oauthLogins.cancel(input.loginId, context.actor, input.reason);
        return { ok: true as const };
      }),
      setDefault: authed.models.setDefault.handler(async ({ context, input }) => {
        await requirePersonalModels(deps, context.actor);
        assertModelProviderAllowed(input.provider);
        const modelId = usableModelId(input.modelId);
        if (!modelId) throw new ORPCError("BAD_REQUEST", { message: "Choose a model" });
        const ownerProfiles = hasOwnerCliProfiles(input.provider);
        const isPersonalCli = connectablePersonalCli(input.provider) !== undefined;
        const cliDeps = {
          prisma: deps.prisma,
          billingEnabled: deps.billing?.modelCreditsEnabled,
          ...deps.personalCli,
        };
        if (isPersonalCli) await assertPersonalCliAvailable(input.provider, cliDeps, "selection");
        // An omitted level keeps the one this model already has in the main list: on the
        // chosen connection first, then on another, as writeModelRole does.
        const savedChoices = async (
          client: Pick<
            PrismaClient,
            "spaceModelRoleChoice" | "userModelRoleChoice" | "spaceSettingOverride"
          >,
        ) => {
          const main = await appliedModelRole(client, context.actor, "main");
          const key = backupChoiceKey({ provider: input.provider, modelId });
          return [...(main.primary ? [main.primary] : []), ...main.backups].filter(
            (choice) => backupChoiceKey(choice) === key,
          );
        };
        const loadModelState = async (
          client: Pick<PrismaClient, "userModelPreference" | "userModelCredential">,
        ) => {
          const [preferences, credentials] = await Promise.all([
            client.userModelPreference.findMany({
              where: {
                userId: context.actor.userId,
                credential: { provider: modelCredentialProviderFilter(input.provider) },
              },
              include: { credential: true },
            }),
            client.userModelCredential.findMany({
              where: {
                userId: context.actor.userId,
                provider: modelCredentialProviderFilter(input.provider),
              },
            }),
          ]);
          return {
            preferences,
            candidates: defaultModelCredentialCandidates({
              // A refresh can remove a model from the profile that used to offer it.
              includeAlternatives: ownerProfiles,
              provider: input.provider,
              modelId: input.modelId,
              preferences,
              credentials,
            }),
          };
        };
        await withTransactionRetry(async () => {
          const { candidates: choices } = await loadModelState(deps.prisma);
          const preparedAuth = new Map(
            await Promise.all(
              choices.map(
                async (candidate) =>
                  [
                    candidate.secretId,
                    await prepareStoredModelAuth(
                      deps.prisma,
                      deps.secrets,
                      context.actor.userId,
                      candidate.secretId,
                      input.provider,
                      input.modelId,
                      codexCatalog,
                      {
                        onExpiredToken: () =>
                          refreshExpiredCredential(
                            context.actor,
                            candidate.secretId,
                            input.provider,
                          ),
                      },
                    ),
                  ] as const,
              ),
            ),
          );
          // Older clients omit the credential ID. Recheck a sole host login in full.
          const sole = choices.length === 1 ? choices[0] : undefined;
          const auth = sole && preparedAuth.get(sole.secretId)?.auth;
          const hostOnly = ownerProfiles && auth?.status === "ready" && auth.ownerProfile === false;
          if (hostOnly) await assertPersonalCliAvailable(input.provider, cliDeps);
          const needsThinking =
            input.thinkingLevel === undefined
              ? (await savedChoices(deps.prisma)).some((choice) => Boolean(choice.thinkingLevel))
              : Boolean(input.thinkingLevel);
          const compatible = input.provider === OPENAI_COMPATIBLE_PROVIDER_ID;
          // Compatible defaults always load the secret so the transaction rechecks it.
          const thinking =
            needsThinking || compatible
              ? await prepareAllowedThinkingLevels(
                  deps,
                  context.actor,
                  input.provider,
                  input.modelId,
                )
              : { allowed: undefined, secret: undefined };
          if (compatible) {
            await assertCompatibleDefaultChange(deps, context.actor, modelId, thinking);
          }
          return deps.prisma.$transaction(
            async (tx) => {
              const { preferences, candidates } = await loadModelState(tx);
              if (candidates.length === 0) {
                throw new ORPCError("NOT_FOUND", {
                  message: `No model credential is connected for ${input.provider}.`,
                });
              }
              if (thinking.secret) {
                const current = await tx.secret.findFirst({
                  where: { id: thinking.secret.id, userId: context.actor.userId, spaceId: null },
                  select: { ciphertext: true },
                });
                if (current?.ciphertext !== thinking.secret.ciphertext) {
                  throw new ORPCError("CONFLICT", { message: "Model credentials changed; retry." });
                }
              }
              const savedModelId = new Map(
                preferences.map((preference) => [preference.credential.id, preference.modelId]),
              );
              const readyIds: string[] = [];
              let authFailure: string | undefined;
              let sawReadable = false;
              for (const candidate of candidates) {
                const prepared = preparedAuth.get(candidate.secretId);
                const current = await tx.secret.findFirst({
                  where: { id: candidate.secretId, userId: context.actor.userId, spaceId: null },
                  select: { id: true, ciphertext: true },
                });
                if (!prepared || (current?.ciphertext ?? null) !== prepared.ref) {
                  throw new ORPCError("CONFLICT", { message: "Model credentials changed; retry." });
                }
                const auth = prepared.auth;
                if (auth.status === "unreadable") continue;
                sawReadable = true;
                if (auth.status === "rejected") {
                  authFailure ??= auth.message;
                  continue;
                }
                // A newly added profile must also rule out switching to the server account.
                const sameHost = hostOnly && candidates.length === 1 && candidate.id === sole?.id;
                if (ownerProfiles && !auth.ownerProfile && !sameHost) continue;
                // The enabled-list check and execution must use the same connection.
                if (compatible && thinking.secret && candidate.secretId !== thinking.secret.id)
                  continue;
                readyIds.push(candidate.id);
              }
              const chosenId = selectDefaultCredentialId({
                provider: input.provider,
                modelId: input.modelId,
                orderedIds: candidates.map((candidate) => candidate.id),
                readyIds,
                savedModelId: (credentialId) => savedModelId.get(credentialId),
              });
              const fallbackId = !sawReadable && !isPersonalCli ? candidates[0]?.id : undefined;
              const credentialId = chosenId ?? fallbackId;
              if (!credentialId) {
                throw new ORPCError("BAD_REQUEST", {
                  message: authFailure ?? UNAVAILABLE_MODEL_FOR_AUTH_MESSAGE,
                });
              }
              const saved = input.thinkingLevel === undefined ? await savedChoices(tx) : [];
              let thinkingLevel: string | null =
                input.thinkingLevel === undefined
                  ? ((saved.find((choice) => choice.credentialId === credentialId) ?? saved[0])
                      ?.thinkingLevel ?? null)
                  : input.thinkingLevel;
              if (thinkingLevel) {
                if (!needsThinking) {
                  throw new ORPCError("CONFLICT", { message: "Model preferences changed; retry." });
                }
                thinkingLevel = clampCatalogThinkingLevel(thinkingLevel, thinking.allowed);
              }
              const target = await modelRoleTarget(tx, context.actor);
              const primary = {
                provider: input.provider,
                modelId,
                thinkingLevel: thinkingLevel as ThinkingLevel | null,
                credentialId,
              };
              await assertInboundMainModel(tx, target, primary);
              await writeModelRole(tx, target, "main", { primary });
              // Older apps edit one model per connection here, so it becomes the connection's own.
              await saveModelPreference(tx, context.actor, credentialId, modelId, thinkingLevel);
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
          );
        }).catch((error: unknown) => {
          throw secretStoreOutage(error);
        });
        await publishPreferences(context.actor.userId);
        return { ok: true as const };
      }),
      saveModelSettings: authed.models.saveModelSettings.handler(async ({ context, input }) => {
        await requirePersonalModels(deps, context.actor);
        await saveConnectionModelSettings(deps, context.actor, input).catch((error: unknown) => {
          throw secretStoreOutage(error);
        });
        await publishPreferences(context.actor.userId);
        return { ok: true as const };
      }),
      rename: authed.models.rename.handler(async ({ context, input }) => {
        const renamed = await deps.prisma.userModelCredential.updateMany({
          where: { id: input.credentialId, userId: context.actor.userId },
          data: { label: input.label },
        });
        if (renamed.count === 0)
          throw new ORPCError("NOT_FOUND", { message: "Connection not found" });
        await publishPreferences(context.actor.userId);
        return { ok: true as const };
      }),
      disconnectPreview: authed.models.disconnectPreview.handler(async ({ context, input }) =>
        modelDisconnectPreview(deps, context.actor, input),
      ),
      disconnect: authed.models.disconnect.handler(async ({ context, input }) => {
        // Retire pending sign-ins in every space first — the credentials are
        // account-wide, so a finishing OAuth session anywhere could otherwise
        // re-persist a credential the delete below just removed. Removing one
        // connection leaves sign-ins that add another account running.
        await deps.oauthLogins.cancelProvider({
          userId: context.actor.userId,
          provider: input.provider,
          credentialId: input.credentialId,
        });
        const cleanup = await withTransactionRetry(() =>
          deps.prisma.$transaction(
            async (tx) => {
              const { userId } = context.actor;
              const provider = modelCredentialProviderFilter(input.provider);
              const connections = await tx.userModelCredential.findMany({
                where: { userId, provider },
              });
              // Older apps disconnect every connection of the provider.
              const existing = input.credentialId
                ? connections.filter((row) => row.id === input.credentialId)
                : connections;
              if (input.credentialId && existing.length === 0) return;
              const ids = existing.map((row) => row.id);
              const lastConnection = existing.length === connections.length;
              const roleRows = disconnectedModelChoices(userId, provider, ids, lastConnection);
              // Its models leave every purpose in the account's models and every Space's,
              // like the connection itself; the tenant scope would otherwise limit the
              // Space deletes to the active Space.
              await tx.userModelRoleChoice.deleteMany({ where: roleRows });
              await runAsSystemInTransaction(
                tx,
                "disconnect a model connection from every Space",
                async () => {
                  await tx.spaceModelRoleChoice.deleteMany({ where: roleRows });
                },
              );
              if (existing.length === 0) return;
              const checkPins = () =>
                assertInboundDisconnect(
                  tx,
                  userId,
                  input.provider,
                  deps.billing?.modelCreditsEnabled,
                  lastConnection ? undefined : deps.secrets,
                );
              if (lastConnection) await checkPins();
              const { jobs, retained } = await prepareCliDisconnect(
                deps,
                tx,
                context.actor,
                input.provider,
                existing,
              );
              await tx.userModelCredential.deleteMany({
                where: {
                  userId,
                  id: { in: ids.filter((id) => !retained.has(id)) },
                },
              });
              // Resolve each pin against the remaining endpoints before the transaction commits.
              if (!lastConnection && input.provider === OPENAI_COMPATIBLE_PROVIDER_ID)
                await checkPins();
              for (const row of existing) {
                await deleteUnreferencedCredentialSecret(tx, {
                  credentialKind: "model",
                  credentialId: row.id,
                  secretId: row.secretId,
                });
              }
              return jobs;
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
          ),
        );
        (deps.providerCatalog ?? providerCatalogCache).invalidate(
          canonicalPiProviderId(input.provider),
        );
        await signalConnectionChange(context.actor.userId);
        for (const job of cleanup ?? [])
          await bestEffort(
            "remove disconnected CLI profile",
            finishOwnerCliCleanup(deps.jobs, job),
          );
        return { ok: true as const };
      }),
      deployment: {
        get: authed.models.deployment.get.handler(({ context }) =>
          getDeploymentModelSettings(deps, context.actor),
        ),
        update: authed.models.deployment.update.handler(async ({ context, input }) => {
          const saved = await updateDeploymentModelSettings(
            deps,
            context.actor,
            input,
            context.signal,
          );
          void deps.events?.publishSpaceChange?.(deploymentModelChangesScope, "deploymentModel");
          return saved;
        }),
      },
    },
  };
}
