import { implement, ORPCError } from "@orpc/server";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type { CatalogReads } from "@rakazo/adapters";
import {
  adminDeploymentModel,
  applyCodexLiveCatalog,
  applyProviderLiveCatalog,
  approvedModelCreditCatalogEntry,
  approvedModelCreditSeesImages,
  assertModelProviderAllowed,
  assertPersonalCliAvailable,
  availableModelCreditOfferings,
  CHATGPT_OAUTH_PROVIDER,
  CLAUDE_CODE_PROVIDER_ID,
  CodexCatalogCache,
  claudeCodeCatalogEntries,
  cliConnectionVersion,
  codexLiveCatalogsForSpace,
  connectablePersonalCli,
  connectedModelSeesImages,
  connectionServesModel,
  createFaviconResolver,
  decisionModelCatalog,
  deploymentModelRole,
  deploymentPaysForReview,
  findConnectedModelCredential,
  hasHostedModelCredits,
  hasOwnerCliProfiles,
  hasReadyModelCredential,
  hiddenCatalogModel,
  isAcpPersonalCli,
  isAutoReviewCheckerConfigured,
  kickModelCredentialRefresh,
  listAvailablePiCatalog,
  McpOAuthBroker,
  McpOAuthDefaultClientSettings,
  mainProviderReviewModel,
  memberHoldsUnspentCreditGrant,
  modelCredentialAuthKindsForSpace,
  modelCreditOfferings,
  modelProviderAllowed,
  modelProviderAllowlist,
  offeredCatalog,
  personalCliAccessCheck,
  personalCliCatalogEntries,
  providerCatalogCache,
  providerLiveCatalogsForSpace,
  runsOnHostedCredits,
  savedCatalogSelections,
  scriptedCatalogEntry,
  spaceCanRunCatalogModel,
  validateCreditOfferingChoice,
  validateSelectedModelChoice,
  withLiveModelSettings,
} from "@rakazo/adapters";
import type {
  Actor,
  ModelCatalogEntry,
  ModelRole,
  ModelRoleChoice,
  ModelRoleView,
  SettingsScope,
} from "@rakazo/contracts";
import {
  canonicalPiProviderId,
  hasLab,
  modelSupportsRole,
  OPENAI_COMPATIBLE_PROVIDER_ID,
} from "@rakazo/contracts";
import { appContract } from "@rakazo/contracts/app-contract";
import { ClientError } from "@rakazo/core";
import type { ValidatedCliConnection } from "@rakazo/db";
import {
  createGroupRepos,
  createRepos,
  personalModelIn,
  recordSecurityEvent,
  runAsTenant,
  SpacePausedError,
  spacePaused,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { procedureSecurityEvent } from "../auth/security-audit.js";
import { createAgentImportServices } from "../bots/agent-import-services.js";
import { createAgentSkillsService } from "../bots/agent-skills.js";
import { createBotRemoval } from "../bots/bot-removal.js";
import { rosterChangeFor } from "../bots/roster-procedures.js";
import { createTaughtSkillsService } from "../bots/taught-skills.js";
import { createMcpServers } from "../integrations/mcp-servers.js";
import { ModelConnectionRefusedError } from "../models/model-connection-errors.js";
import { createModelConnector, prepareAllowedThinkingLevels } from "../models/model-credentials.js";
import type { RouterDeps } from "../router.js";
import { createRoutineAnnouncer } from "../routines/routines.js";
import { spaceChangesFor } from "../spaces/space-change-procedures.js";
import {
  ModelCreditOfferingUnavailableError,
  UnsupportedThinkingLevelError,
} from "./model-role-errors.js";
import { deploymentModelAccess, meDto } from "./shared.js";

/**
 * Runs an authenticated procedure with row-level security scoped to the actor's
 * Space. A streamed result is read after the procedure returns, so each step of
 * its iterator re-enters the same scope.
 */
async function asTenant<T extends { output: unknown }>(
  actor: Actor,
  next: () => T | PromiseLike<T>,
): Promise<T> {
  const result = await runAsTenant(actor, next);
  const output = result.output;
  if (!output || typeof output !== "object" || !(Symbol.asyncIterator in output)) return result;
  const iterator = output as AsyncIterator<unknown> & AsyncIterable<unknown>;
  const scoped: AsyncIterableIterator<unknown> = {
    next: (...args) => runAsTenant(actor, () => iterator.next(...args)),
    return: (value) =>
      runAsTenant(actor, () => iterator.return?.(value) ?? { done: true as const, value }),
    throw: (error) =>
      runAsTenant(actor, () => (iterator.throw ? iterator.throw(error) : Promise.reject(error))),
    [Symbol.asyncIterator]() {
      return scoped;
    },
  };
  return { ...result, output: scoped };
}

export function createRouterContext(deps: RouterDeps) {
  const os = implement(appContract).$context<{
    actor: Actor | null;
    /** Whether the actor's space was paused when membership was resolved, avoiding a second read. */
    spacePaused?: boolean;
    /** The signed-in user's labs flags from session auth, avoiding a second user read. */
    userLabs?: string[];
    /** The signed-in session, so a push token ends with the session that registered it. */
    sessionId?: string;
    browserSessionCookie?: string;
    desktopDevice?: boolean;
    nativeSessionId?: string;
    signal?: AbortSignal;
    /** Re-runs the request's auth so a long-lived stream notices sign-out and revocation. */
    stillAuthorized?: () => Promise<boolean>;
  }>();
  const repos = createRepos(deps.prisma, {
    phoneCallsEnabled: deps.env?.phoneCallsEnabled,
    phoneCallRingSeconds: deps.env?.phoneCallRingSeconds,
  });
  const onboardingDeps = {
    prisma: deps.prisma,
    events: deps.events,
    connectors: deps.connectors,
    jobs: deps.jobs,
  };
  const mcpOAuth = deps.mcpOAuth ?? new McpOAuthBroker(deps.prisma, deps.secrets);
  const mcpOAuthDefaults =
    deps.mcpOAuthDefaults ?? new McpOAuthDefaultClientSettings(deps.prisma, deps.secrets);
  const mcpServers = createMcpServers(deps, mcpOAuth);
  const { prepareMcpServer, insertMcpServer } = mcpServers;
  const announceRoutine = createRoutineAnnouncer(deps);
  const codexCatalog = deps.codexCatalog ?? new CodexCatalogCache();
  const { verifyModelConnection, connectModelCredential } = createModelConnector(
    deps,
    codexCatalog,
  );
  const favicons = deps.favicons ?? createFaviconResolver();
  const refreshExpiredCredential =
    deps.refreshExpiredModelCredential ??
    ((scope: { userId: string; spaceId: string }, secretId: string, provider: string) =>
      kickModelCredentialRefresh(deps.prisma, deps.secrets, scope, secretId, provider));
  const botModelValidation = (actor: Actor) => ({
    prisma: deps.prisma,
    secretStore: deps.secrets,
    codexCatalog,
    refreshExpiredCredential,
    hostedProvider: deps.billing?.modelCreditsEnabled ? deps.env.defaultProvider : undefined,
    defaultModel: async () => {
      const me = await meDto(deps, actor);
      return {
        provider: me.defaultProvider,
        model: me.defaultModel,
        credentialId: me.defaultCredentialId,
      };
    },
  });
  const groupRepos = createGroupRepos(deps.prisma);
  const removeBot = createBotRemoval(deps, repos);
  const agentImportServices = createAgentImportServices({
    deps,
    repos,
    groupRepos,
    codexCatalog,
    verifyModelConnection,
    botModelValidation,
    prepareMcpServer,
    insertMcpServer,
    announceRoutine,
  });
  // The scripted fixture only exists to drive the scripted runtime; a real runtime
  // cannot execute it, so it stays out of the user-facing catalog otherwise.
  type CatalogMode = "display" | "runnable";
  const chatCatalog = async (
    actor: Actor,
    mode: CatalogMode,
    role: ModelRole = "main",
    reads?: CatalogReads,
  ) => {
    const catalog = await catalogForSpace(actor, mode, role, reads);
    return deps.env.agentRuntime === "scripted" ? [...catalog, scriptedCatalogEntry] : catalog;
  };
  const catalogForSpace = async (
    actor: Actor,
    mode: CatalogMode,
    role: ModelRole,
    reads: CatalogReads = new Map(),
  ) => {
    const auth = await modelCredentialAuthKindsForSpace(
      deps.prisma,
      deps.secrets,
      actor,
      deps.billing?.modelCreditsEnabled ? deps.env.defaultProvider : undefined,
      mode,
    );
    const configured = deps.billing?.modelCreditsEnabled
      ? (modelCreditOfferings()?.offerings ?? [])
      : [];
    // Narrowed before any offering is read, so an excluded provider's key is never decrypted.
    const allowlist = modelProviderAllowlist();
    const fundedProviders = new Set(
      (
        await Promise.all(
          [...new Set(configured.map((entry) => entry.provider))]
            .filter((provider) => modelProviderAllowed(allowlist, provider))
            .map(async (provider) =>
              (await hasHostedModelCredits(deps.prisma, actor, provider, true)) ? provider : null,
            ),
        )
      ).filter((provider): provider is string => provider !== null),
    );
    const approved = fundedProviders.size
      ? await availableModelCreditOfferings(deps.prisma, deps.secrets, {
          providers: fundedProviders,
          reads,
        })
      : [];
    const available = listAvailablePiCatalog(auth.byProvider, auth.byModel);
    const [live, providerLive] = await Promise.all([
      codexLiveCatalogsForSpace(deps.prisma, deps.secrets, actor, auth, codexCatalog, {
        // An expired bearer yields no catalog this round; kick the runtime's
        // locked refresh so the next read can see the account's real list.
        onExpiredToken: (secretId) =>
          refreshExpiredCredential(actor, secretId, CHATGPT_OAUTH_PROVIDER),
      }),
      providerLiveCatalogsForSpace(
        deps.prisma,
        deps.secrets,
        actor,
        auth,
        deps.providerCatalog ?? providerCatalogCache,
      ),
    ]);
    const codexMerged = live.size > 0 ? applyCodexLiveCatalog(available, auth, live) : available;
    let selected = providerLive.size
      ? await savedCatalogSelections(deps.prisma, actor.userId)
      : undefined;
    const deploymentClaudeCode =
      !deps.billing?.modelCreditsEnabled &&
      deps.env.deploymentModelConfigured &&
      deps.env.defaultProvider === CLAUDE_CODE_PROVIDER_ID &&
      modelProviderAllowed(allowlist, CLAUDE_CODE_PROVIDER_ID) &&
      !(await personalCliAccessCheck({ prisma: deps.prisma, billingEnabled: false })());
    const personalCliEntries =
      role === "main"
        ? (
            await personalCliCatalogEntries({
              prisma: deps.prisma,
              billingEnabled: deps.billing?.modelCreditsEnabled,
              hostEligible: deps.personalCli?.hostEligible,
            })
          ).filter((entry) => !(deploymentClaudeCode && entry.provider === CLAUDE_CODE_PROVIDER_ID))
        : [];
    const baseEntries = withLiveModelSettings(
      auth,
      applyProviderLiveCatalog(codexMerged, auth, providerLive, selected),
    );
    const deploymentClaudeCodeEntries: ModelCatalogEntry[] = deploymentClaudeCode
      ? claudeCodeCatalogEntries(deps.env.defaultModel)
          .filter(
            (entry) =>
              !baseEntries.some(
                (existing) => existing.provider === entry.provider && existing.id === entry.id,
              ),
          )
          .map((entry) => ({ ...entry, managed: true }))
      : [];
    const merged: ModelCatalogEntry[] = [
      ...baseEntries,
      ...deploymentClaudeCodeEntries,
      ...personalCliEntries,
      ...(role === "approval"
        ? decisionModelCatalog().filter((entry) =>
            modelProviderAllowed(modelProviderAllowlist(), entry.provider),
          )
        : []),
    ];
    for (const offering of approved) {
      if (
        !modelProviderAllowed(modelProviderAllowlist(), offering.provider) ||
        !fundedProviders.has(offering.provider) ||
        merged.some(
          (entry) => entry.provider === offering.provider && entry.id === offering.modelId,
        )
      )
        continue;
      const entry =
        listAvailablePiCatalog({ [offering.provider]: "api_key" }).find(
          (entry) => entry.provider === offering.provider && entry.id === offering.modelId,
        ) ??
        (await approvedModelCreditCatalogEntry(
          deps.prisma,
          deps.secrets,
          offering.provider,
          offering.modelId,
          reads,
        ));
      if (entry) merged.push(entry);
    }
    // Legacy decision protocols have their own prices, outside the bundled chat catalog.
    const canRun = (entry: ModelCatalogEntry) =>
      (entry.protocol === "decisions" && !modelCreditOfferings()) ||
      spaceCanRunCatalogModel(auth, entry);
    // A connected provider's saved choice stays listed after new users stop being offered it.
    if (
      !selected &&
      merged.some(
        (entry) =>
          (auth.byProvider[entry.provider] ||
            auth.byModel[entry.provider] ||
            entry.provider === auth.managedProvider ||
            auth.managedProviders?.includes(entry.provider)) &&
          (hiddenCatalogModel(entry) || !canRun(entry)),
      )
    )
      selected = await savedCatalogSelections(deps.prisma, actor.userId);
    // A saved choice stays listed so its role can still be edited; its runs ask for a key.
    return offeredCatalog(merged, selected)
      .filter(
        (entry) =>
          (canRun(entry) &&
            (!modelCreditOfferings() ||
              !runsOnHostedCredits(auth, entry) ||
              approved.some(
                (offering) => offering.provider === entry.provider && offering.modelId === entry.id,
              ))) ||
          selected?.has(`${entry.provider}:${entry.id}`),
      )
      .map((entry) => {
        const offering = approved.find(
          (offering) =>
            offering.provider === entry.provider &&
            offering.modelId === entry.id &&
            fundedProviders.has(entry.provider),
        );
        return offering
          ? {
              ...entry,
              creditOfferingId: offering.id,
              ...(offering.label ? { offeringLabel: offering.label } : {}),
            }
          : entry;
      })
      .map((entry) =>
        (
          modelCreditOfferings()
            ? Boolean(entry.creditOfferingId)
            : entry.provider === auth.managedProvider ||
              auth.managedProviders?.includes(entry.provider)
        )
          ? {
              ...entry,
              managed: true,
              billing: runsOnHostedCredits(auth, entry) ? "Uses Rakazo credits" : entry.billing,
            }
          : entry,
      );
  };

  // Shown where a member chose no model, so the list names what actually runs and whether
  // the deployment pays for it.
  const deploymentDefault = async (
    actor: Actor,
    role: ModelRole,
    scope?: SettingsScope,
  ): Promise<Pick<ModelRoleView, "deploymentPrimary" | "deploymentIncluded">> => {
    if (role === "main") {
      const settings = await deps.prisma.deploymentSettings.findUnique({
        where: { id: "default" },
      });
      if (!deps.env.deploymentModelConfigured && !adminDeploymentModel(settings))
        return { deploymentPrimary: null };
      const access = await bestEffort(
        "read main model default funding",
        deploymentModelAccess(deps, actor, settings),
      );
      return {
        deploymentPrimary: access?.hasDeployment
          ? deploymentModelRole(role, {
              settings,
              deployment: { provider: deps.env.defaultProvider, model: deps.env.defaultModel },
              unspentCreditGrant:
                deps.billing?.modelCreditsEnabled === true &&
                (await memberHoldsUnspentCreditGrant(deps.prisma, actor)),
            }).primary
          : null,
      };
    }
    const creditsEnabled = deps.billing?.modelCreditsEnabled === true;
    let deploymentPrimary = deploymentModelRole(role, {
      includedApproval: creditsEnabled,
    }).primary;
    if (
      role === "approval" &&
      (!deploymentPrimary ||
        !isAutoReviewCheckerConfigured({
          checker: { provider: deploymentPrimary.provider, model: deploymentPrimary.modelId },
        }))
    ) {
      try {
        const ready =
          deploymentPrimary !== null &&
          (await hasReadyModelCredential(
            deps.prisma,
            deps.secrets,
            actor,
            deploymentPrimary.provider,
            deploymentPrimary.modelId,
            { codexCatalog, allowPrivateEndpoint: deps.env.mcpAllowPrivateEndpoint },
          ));
        // Runs then check with the main provider's small model (effectiveApprovalModel).
        if (!ready)
          deploymentPrimary = await mainProviderReviewModel(
            { prisma: deps.prisma, secretStore: deps.secrets },
            actor,
            scope,
          );
      } catch (error) {
        if (!(error instanceof SecretStoreUnavailableError)) throw error;
        await bestEffort("read approval model default", Promise.reject(error));
        // Approval availability is advisory, so a temporary outage can omit the default.
        deploymentPrimary = null;
      }
    }
    return role === "approval" &&
      deploymentPrimary &&
      deploymentPaysForReview(
        { provider: deploymentPrimary.provider, model: deploymentPrimary.modelId },
        creditsEnabled,
      )
      ? { deploymentPrimary, deploymentIncluded: true }
      : { deploymentPrimary };
  };
  /**
   * The main role also says whether its model reads images where runs use it, so settings
   * offer a computer-use model when screen work needs one. Left out when it cannot be told.
   */
  const withImageInput = async (
    actor: Actor,
    role: ModelRole,
    view: ModelRoleView,
    reads: CatalogReads = new Map(),
  ): Promise<ModelRoleView> => {
    const choice = role === "main" ? (view.primary ?? view.deploymentPrimary) : null;
    if (!choice) return view;
    try {
      if (choice.creditOfferingId || (!view.primary && modelCreditOfferings())) {
        const offering = modelCreditOfferings()?.offerings.find(
          (entry) =>
            entry.provider === choice.provider &&
            entry.modelId === choice.modelId &&
            (!choice.creditOfferingId || entry.id === choice.creditOfferingId),
        );
        if (
          !offering ||
          !deps.billing?.modelCreditsEnabled ||
          !(await hasHostedModelCredits(deps.prisma, actor, choice.provider, true))
        )
          return { ...view, seesImages: false };
        return {
          ...view,
          seesImages: await approvedModelCreditSeesImages(
            deps.prisma,
            deps.secrets,
            choice.provider,
            choice.modelId,
            reads,
          ),
        };
      }
      const [credential, catalog] = await Promise.all([
        // The deployment's model runs on the deployment's key, never a member's connection.
        view.primary
          ? findConnectedModelCredential(
              deps.prisma,
              deps.secrets,
              actor,
              choice.provider,
              choice.modelId,
              { credentialId: choice.credentialId },
            )
          : null,
        // Only an account-listed model needs the live catalog; the rest are known offline.
        canonicalPiProviderId(choice.provider) === CHATGPT_OAUTH_PROVIDER
          ? chatCatalog(actor, "display", role, reads)
          : [],
      ]);
      const entry = catalog.find(
        (entry) =>
          entry.provider === canonicalPiProviderId(choice.provider) && entry.id === choice.modelId,
      );
      const seesImages = await connectedModelSeesImages(
        { prisma: deps.prisma, secretStore: deps.secrets },
        actor.userId,
        choice.provider,
        choice.modelId,
        credential,
        entry?.images,
      );
      return { ...view, seesImages };
    } catch {
      return view;
    }
  };
  const modelRoleCatalog = async (
    actor: Actor,
    role: ModelRole,
    mode: CatalogMode,
    reads?: CatalogReads,
  ): Promise<ModelCatalogEntry[]> => {
    const catalog = await chatCatalog(actor, mode, role, reads);
    return withServingConnections(
      actor,
      catalog.filter((entry) => modelSupportsRole(entry, role)),
      mode,
    );
  };
  /**
   * The space's catalog merges what any of a provider's connections can run. Where two
   * accounts differ (one ChatGPT plan lists a model the other does not), each entry names
   * the connections that can run it.
   */
  const withServingConnections = async (
    actor: Actor,
    catalog: ModelCatalogEntry[],
    mode: CatalogMode,
  ): Promise<ModelCatalogEntry[]> => {
    const connections = await deps.prisma.userModelCredential.findMany({
      where: personalModelIn(actor),
      select: { id: true, provider: true, secretId: true },
    });
    // Every entry checks the same connections, so their rows are read once for the whole list.
    const requestServingDeps = { ...servingDeps, mode, reads: new Map() };
    const byProvider = new Map<string, typeof connections>();
    for (const connection of connections) {
      const provider = canonicalPiProviderId(connection.provider);
      byProvider.set(provider, [...(byProvider.get(provider) ?? []), connection]);
    }
    return Promise.all(
      catalog.map(async (entry) => {
        const owners = byProvider.get(canonicalPiProviderId(entry.provider)) ?? [];
        // Explicit credit routes keep their personal alternatives independently scoped.
        // Legacy managed models and decision protocols still share provider-level access.
        if (
          (owners.length < 2 && !entry.creditOfferingId) ||
          entry.placeholder ||
          entry.protocol === "decisions" ||
          (entry.managed && !entry.creditOfferingId)
        )
          return entry;
        const flags = await Promise.all(
          owners.map((owner) =>
            connectionServesModel(
              requestServingDeps,
              actor.userId,
              owner,
              entry.provider,
              entry.id,
            ),
          ),
        );
        const serving = owners.filter((_, index) => flags[index]).map((owner) => owner.id);
        return serving.length === owners.length ? entry : { ...entry, credentialIds: serving };
      }),
    );
  };
  const servingDeps = { prisma: deps.prisma, secretStore: deps.secrets, codexCatalog };
  /** The connection serving each choice (null when deployment-managed), the one runs use. */
  const validateRoleChoices = async (
    actor: Actor,
    role: ModelRole,
    choices: ModelRoleChoice[],
    reads: CatalogReads = new Map(),
    options: { allowCli?: boolean } = {},
  ): Promise<ValidatedCliConnection | undefined> => {
    if (choices.length === 0) return;
    let validatedCli: ValidatedCliConnection | undefined;
    const catalog = await modelRoleCatalog(actor, role, "runnable", reads);
    for (const choice of choices) {
      assertModelProviderAllowed(choice.provider);
      const isPersonalCli = connectablePersonalCli(choice.provider) !== undefined;
      if (isAcpPersonalCli(choice.provider) && (role !== "main" || options.allowCli === false)) {
        throw new ORPCError("BAD_REQUEST", {
          message:
            role === "main"
              ? "Local CLI connections can only be used as the main model, not as a backup model."
              : "Local CLI connections can only be used as the main model.",
        });
      }
      const deploymentClaudeCode =
        !choice.credentialId &&
        choice.provider === CLAUDE_CODE_PROVIDER_ID &&
        !deps.billing?.modelCreditsEnabled &&
        deps.env.deploymentModelConfigured &&
        deps.env.defaultProvider === CLAUDE_CODE_PROVIDER_ID;
      if (isPersonalCli && !deploymentClaudeCode) {
        await assertPersonalCliAvailable(
          choice.provider,
          {
            prisma: deps.prisma,
            billingEnabled: deps.billing?.modelCreditsEnabled,
            ...deps.personalCli,
          },
          "selection",
        );
      }
      const entry = catalog.find(
        (entry) =>
          entry.provider === canonicalPiProviderId(choice.provider) && entry.id === choice.modelId,
      );
      if (choice.creditOfferingId) {
        if (
          !deps.billing?.modelCreditsEnabled ||
          !(await validateCreditOfferingChoice(
            deps.prisma,
            deps.secrets,
            actor,
            choice.provider,
            choice.modelId,
            choice.creditOfferingId,
            reads,
          )) ||
          !entry ||
          entry.creditOfferingId !== choice.creditOfferingId ||
          (role === "computer" && entry.images === false)
        )
          throw new ModelCreditOfferingUnavailableError();
        if (
          choice.thinkingLevel &&
          entry.thinkingLevels &&
          !entry.thinkingLevels.includes(choice.thinkingLevel)
        )
          throw new UnsupportedThinkingLevelError();
        continue;
      }
      // A row pinned to a connection runs only there, never on the deployment's.
      const resolution = { credentialId: choice.credentialId, reads };
      const credential = await findConnectedModelCredential(
        deps.prisma,
        deps.secrets,
        actor,
        choice.provider,
        choice.modelId,
        resolution,
      );
      // Computer mode runs only on the member's own connections.
      if (
        !credential &&
        (role === "computer" ||
          choice.credentialId ||
          !(entry && "managed" in entry && entry.managed))
      )
        throw new ORPCError("BAD_REQUEST", { message: "Connect that model provider first" });
      // Another account of the provider listing the model does not make it run on this one;
      // the catalog names the connections that can, as the picker shows.
      if (
        credential &&
        choice.credentialId &&
        entry?.credentialIds &&
        !entry.credentialIds.includes(choice.credentialId)
      )
        throw new ORPCError("BAD_REQUEST", {
          message: "That model is not available for this connection",
        });
      if (
        role === "computer" &&
        !(await connectedModelSeesImages(
          { prisma: deps.prisma, secretStore: deps.secrets },
          actor.userId,
          choice.provider,
          choice.modelId,
          credential,
          entry?.images,
        ))
      )
        throw new ORPCError("BAD_REQUEST", { message: "Choose a model that can see images" });
      if (choice.thinkingLevel) {
        const { allowed } = await prepareAllowedThinkingLevels(
          deps,
          actor,
          choice.provider,
          choice.modelId,
          resolution,
        );
        if (allowed && !allowed.includes(choice.thinkingLevel))
          throw new ORPCError("BAD_REQUEST", {
            message: `Thinking level must be one of: ${allowed.join(", ")}`,
          });
      }
      if (credential && hasOwnerCliProfiles(choice.provider)) {
        validatedCli = await cliConnectionVersion(
          deps.prisma,
          deps.secrets,
          actor.userId,
          credential,
          reads,
        );
        if (!validatedCli)
          throw new ModelConnectionRefusedError("Connect that model provider first");
      } else if (entry && !entry.placeholder && choice.provider !== OPENAI_COMPATIBLE_PROVIDER_ID)
        continue;
      const error = await validateSelectedModelChoice(
        deps.prisma,
        deps.secrets,
        actor,
        choice.provider,
        choice.modelId,
        credential,
        resolution,
      );
      if (error || (choice.provider !== OPENAI_COMPATIBLE_PROVIDER_ID && !isPersonalCli))
        throw new ORPCError("BAD_REQUEST", {
          message: error ?? "That model is not available for this connection",
        });
    }
    return validatedCli;
  };
  const taughtSkills = createTaughtSkillsService({
    prisma: deps.prisma,
    events: deps.events,
    jobs: deps.jobs,
    sandbox: deps.sandbox,
    home: deps.home,
    dataDir: deps.dataDir,
  });
  const agentSkills = createAgentSkillsService(deps.prisma, deps.events);

  const signedIn = os.middleware(async ({ context, next, path }) => {
    const actor = context.actor;
    if (!actor) throw new ORPCError("UNAUTHORIZED");
    const route = path.join(".");
    if (route === "spaces.list" || route === "organizations.list")
      return asTenant(actor, () => next({ context: { ...context, actor } }));
    const paused = context.spacePaused ?? (await spacePaused(deps.prisma, actor.spaceId));
    if (
      paused &&
      route !== "notifications.subscribe" &&
      route !== "notifications.subscribeCalls" &&
      route !== "notifications.declineIncomingCall"
    )
      throw new SpacePausedError();
    return asTenant(actor, () => next({ context: { ...context, actor, spacePaused: paused } }));
  });

  const authed = os.use(signedIn).use(async ({ context, next, path }, input) => {
    const result = await next();
    const event = procedureSecurityEvent(path, input, context.actor, result.output);
    if (event) await recordSecurityEvent(event);
    const rosterChange = rosterChangeFor(path, context.actor, input, result.output);
    if (rosterChange) void deps.events?.publishRosterChange?.(rosterChange);
    for (const kind of spaceChangesFor(path))
      void deps.events?.publishSpaceChange?.(context.actor.spaceId, kind);
    return result;
  });

  const callsEnabled = authed.use(async ({ next }) => {
    if (!deps.env?.phoneCallsEnabled) throw new ORPCError("NOT_FOUND");
    return next();
  });

  const readUserLabs = async (actor: Actor, userLabs: string[] | undefined) => {
    if (userLabs !== undefined) return userLabs;
    const user = await deps.prisma.user.findUnique({
      where: { id: actor.userId },
      select: { labs: true },
    });
    return user?.labs;
  };

  const calendarEnabled = authed.use(async ({ context, next }) => {
    if (deps.env?.deploymentLabs?.includes("calendar")) return next();
    if (!hasLab(await readUserLabs(context.actor, context.userLabs), "calendar")) {
      throw new ClientError("FORBIDDEN", "Calendar is not enabled for this account");
    }
    return next();
  });

  const mailEnabled = authed.use(async ({ context, next }) => {
    if (deps.env?.deploymentLabs?.includes("mail")) return next();
    if (!hasLab(await readUserLabs(context.actor, context.userLabs), "mail")) {
      throw new ClientError("FORBIDDEN", "Mail is not enabled for this account");
    }
    return next();
  });

  return {
    deps,
    os,
    repos,
    onboardingDeps,
    mcpOAuth,
    mcpOAuthDefaults,
    ...mcpServers,
    announceRoutine,
    codexCatalog,
    connectModelCredential,
    favicons,
    refreshExpiredCredential,
    botModelValidation,
    removeBot,
    agentImportServices,
    chatCatalog,
    withServingConnections,
    deploymentDefault,
    withImageInput,
    modelRoleCatalog,
    validateRoleChoices,
    groupRepos,
    taughtSkills,
    agentSkills,
    authed,
    callsEnabled,
    calendarEnabled,
    mailEnabled,
  };
}

export type RouterContext = ReturnType<typeof createRouterContext>;
