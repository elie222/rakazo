import type { AgentRunRequest, SecretStore } from "@rakazo/adapter-kit";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type {
  ModelRole,
  ModelRoleChoice,
  ModelRoleSettings,
  SettingsScope,
} from "@rakazo/contracts";
import { backupChoiceKey, modelRoleConnectionId, usableModelId } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  appliedModelRole,
  cachedRead,
  getModelRole,
  holdsUnspentCreditGrant,
  modelRoleTarget,
  organizationForMember,
  organizationModelConnectionIn,
  runAsSystem,
} from "@rakazo/db";
import {
  isAutoReviewCheckerConfigured,
  resolveAutoReviewChecker,
} from "../approvals/auto-review.js";
import {
  approvedModelCreditOffering,
  cheapestModelCreditOffering,
  modelCreditOfferings,
} from "../model-credits/offerings.js";
import type { SavedDeploymentModel } from "./deployment-model.js";
import { adminDeploymentModel, resolveDeploymentModel } from "./deployment-model.js";
import { modelProviderAllowed, modelProviderAllowlist } from "./model-provider-allowlist.js";
import { modelProviderDefinition } from "./model-provider-registry.js";
import type { ConnectedModelResolution, ModelChoice, ModelCredential } from "./model-selection.js";
import { findConnectedModelCredential } from "./model-selection.js";

export const ORGANIZATION_MODEL_CONNECTION_PREFIX = "organization:";

/** The deployment's configuration that stands in for a member who chose nothing. */
export type DeploymentModelDefaults = {
  /** The default saved for everyone, ahead of the environment's while it applies. */
  settings?: SavedDeploymentModel | null;
  /** The environment's model, when the deployment can run it. */
  deployment?: { provider: string; model: string } | null;
  env?: NodeJS.ProcessEnv;
  includedApproval?: boolean;
  /** The member's own-key organization still has its one-time credit grant to spend. */
  unspentCreditGrant?: boolean;
};

/** What runs for a purpose without a member's choice, in the same shape as one. */
export function deploymentModelRole(
  role: ModelRole,
  defaults: DeploymentModelDefaults,
): ModelRoleSettings {
  if (role === "approval") {
    const checker = resolveAutoReviewChecker(defaults.env, defaults.includedApproval);
    return {
      primary: checker ? { provider: checker.provider, modelId: checker.model } : null,
      backups: [],
    };
  }
  // No computer model means the main model works the screen itself.
  if (role === "computer") return { primary: null, backups: [] };
  // So the grant pays for many replies rather than a few expensive ones. Without offerings the
  // deployment's one model is the only one there is.
  const cheapest = defaults.unspentCreditGrant
    ? cheapestModelCreditOffering(defaults.env)
    : undefined;
  if (cheapest)
    return { primary: { provider: cheapest.provider, modelId: cheapest.modelId }, backups: [] };
  const admin = adminDeploymentModel(defaults.settings, defaults.env);
  const provider =
    admin?.provider ?? defaults.settings?.defaultModelProvider ?? defaults.deployment?.provider;
  const modelId =
    admin?.modelId ??
    usableModelId(defaults.settings?.defaultModelId) ??
    usableModelId(defaults.deployment?.model);
  const offerings = modelCreditOfferings(defaults.env);
  if (
    offerings &&
    !offerings.offerings.some((entry) => entry.provider === provider && entry.modelId === modelId)
  ) {
    const fallback = offerings.offerings.find((entry) => entry.id === offerings.defaultOfferingId);
    return {
      primary: fallback ? { provider: fallback.provider, modelId: fallback.modelId } : null,
      backups: [],
    };
  }
  return { primary: provider && modelId ? { provider, modelId } : null, backups: [] };
}

export type EffectiveModelRole = ModelRoleSettings & {
  /** Whose model leads: the member's own, the deployment's, or nobody's. */
  primarySource: "member" | "deployment" | null;
  reviewerBlocked?: boolean;
};

/** The member's ordered models for a purpose, with the deployment's filling what they left empty. */
export async function effectiveModelRole(
  prisma: Pick<
    PrismaClient,
    "spaceModelRoleChoice" | "userModelRoleChoice" | "spaceSettingOverride"
  >,
  scope: { userId: string; spaceId: string },
  role: ModelRole,
  defaults: DeploymentModelDefaults,
  requested?: SettingsScope,
): Promise<EffectiveModelRole> {
  const own = await appliedModelRole(prisma, scope, role, requested);
  return withModelDefaults(own, role, defaults);
}

export function withModelDefaults(
  own: ModelRoleSettings,
  role: ModelRole,
  defaults: DeploymentModelDefaults,
): EffectiveModelRole {
  if (own.primary) return { ...own, primarySource: "member" };
  const deployment = deploymentModelRole(role, defaults);
  return {
    primary: deployment.primary,
    backups: own.backups.length ? own.backups : deployment.backups,
    primarySource: deployment.primary ? "deployment" : null,
  };
}

/**
 * The model a run's actions are checked with in Auto. When nobody chose one and the deployment's
 * reviewer cannot run (no operator key and no connection of the member's for it), the small model
 * of the member's main provider checks them on the same connection.
 */
export async function effectiveApprovalModel(
  deps: { prisma: PrismaClient; secretStore: Pick<SecretStore, "load"> },
  scope: { userId: string; spaceId: string },
  defaults: DeploymentModelDefaults,
): Promise<EffectiveModelRole> {
  const role = await effectiveModelRole(deps.prisma, scope, "approval", defaults);
  const checker = role.primary;
  if (role.primarySource === "member") return role;
  if (
    checker &&
    (isAutoReviewCheckerConfigured({
      env: defaults.env,
      checker: { provider: checker.provider, model: checker.modelId },
    }) ||
      (await findConnectedModelCredential(deps.prisma, deps.secretStore, scope, checker.provider)))
  )
    return role;
  // A store outage leaves the deployment's reviewer, as before there was a fallback.
  const reviewer = await mainProviderReviewModel(deps, scope).catch((error: unknown) => {
    if (error instanceof SecretStoreUnavailableError) return null;
    throw error;
  });
  if (reviewer) return { ...role, primary: reviewer, primarySource: "member" };
  if (role.backups.length) return role;
  // A policy-hidden reviewer is different from never configuring Auto review.
  const target = await modelRoleTarget(deps.prisma, scope);
  const saved = await getModelRole(deps.prisma, target, "approval");
  return saved.primary?.credentialId || saved.backups.some((row) => row.credentialId)
    ? { ...role, reviewerBlocked: true }
    : role;
}

/**
 * The small model of the member's main provider, on the connection that serves their main model.
 * None for a main model paid with credits or an organization connection, which fund only the
 * models they offer.
 */
export async function mainProviderReviewModel(
  deps: { prisma: PrismaClient; secretStore: Pick<SecretStore, "load"> },
  scope: { userId: string; spaceId: string },
  requested?: SettingsScope,
): Promise<ModelRoleChoice | null> {
  const main = await resolveMemberMainModel(deps, scope, requested);
  const modelId = main && modelProviderDefinition(main.provider)?.reviewModel;
  if (!main?.credential || !modelId) return null;
  return { provider: main.provider, modelId, credentialId: main.credential.id };
}

/** Whether the member's own-key organization still has some of its one-time credit grant. */
export async function memberHoldsUnspentCreditGrant(
  prisma: PrismaClient,
  scope: { userId: string; spaceId: string },
): Promise<boolean> {
  // Only a choice among offerings depends on the grant, so without them nothing is read.
  if (!modelCreditOfferings()) return false;
  const membership = await organizationForMember(prisma, scope);
  if (!membership) return false;
  return holdsUnspentCreditGrant(prisma, membership.organizationId);
}

export type MemberMainModel = ModelRoleChoice & {
  /** The connection that serves it; null when only the deployment can. */
  credential: ModelCredential;
  organizationConnectionId?: string;
};

export async function selectedOrganizationModelConnection(
  prisma: PrismaClient,
  scope: { userId: string; spaceId: string },
  connectionId: string,
  provider: string,
  modelId: string,
) {
  if (!connectionId.startsWith(ORGANIZATION_MODEL_CONNECTION_PREFIX)) return null;
  const id = connectionId.slice(ORGANIZATION_MODEL_CONNECTION_PREFIX.length);
  const find = (selectedId?: string) =>
    runAsSystem("authorize the selected organization model", () =>
      prisma.organizationModelConnection.findFirst({
        where: { id, provider, modelId, ...organizationModelConnectionIn(scope, selectedId) },
        select: { ciphertext: true, secretId: true, supportsImages: true },
      }),
    );
  const selected = await find(id);
  if (selected) return selected;
  const unchosen = await defaultOrganizationMainModel(prisma, scope);
  return unchosen?.organizationConnectionId === id ? find() : null;
}

/** The member's explicit organization selection, before checking connection access. */
export async function memberOrganizationMainModel(
  prisma: PrismaClient,
  scope: { userId: string; spaceId: string },
): Promise<MemberMainModel | null> {
  return cachedRead(
    prisma,
    `memberOrganizationMainModel:${scope.spaceId}:${scope.userId}`,
    async () => {
      const organization = await prisma.spaceMember.findUnique({
        where: { spaceId_userId: { spaceId: scope.spaceId, userId: scope.userId } },
        select: {
          organizationModelConnectionId: true,
          organizationModelProvider: true,
          organizationModelId: true,
        },
      });
      if (
        organization?.organizationModelConnectionId &&
        organization.organizationModelProvider &&
        organization.organizationModelId
      ) {
        return {
          provider: organization.organizationModelProvider,
          modelId: organization.organizationModelId,
          credential: null,
          organizationConnectionId: organization.organizationModelConnectionId,
        };
      }
      return null;
    },
  );
}

/**
 * The organization's oldest shared model, for a member who chose no model where the server has
 * none either. Resolved on each use rather than saved, so it is never mistaken for a choice.
 */
export async function defaultOrganizationMainModel(
  prisma: PrismaClient,
  scope: { userId: string; spaceId: string },
): Promise<MemberMainModel | null> {
  if (resolveDeploymentModel().configured) return null;
  return cachedRead(
    prisma,
    `defaultOrganizationMainModel:${scope.spaceId}:${scope.userId}`,
    async () => {
      const membership = await prisma.spaceMember.findUnique({
        where: { spaceId_userId: { spaceId: scope.spaceId, userId: scope.userId } },
        select: { organizationModelConnectionId: true },
      });
      if (!membership || membership.organizationModelConnectionId) return null;
      const [own, settings] = await Promise.all([
        appliedModelRole(prisma, scope, "main"),
        prisma.deploymentSettings.findUnique({ where: { id: "default" } }),
      ]);
      if (own.primary || own.backups.length || adminDeploymentModel(settings)) return null;
      const shared = await runAsSystem("read the organization models a member can use", () =>
        prisma.organizationModelConnection.findMany({
          where: organizationModelConnectionIn(scope),
          select: { id: true, provider: true, modelId: true },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        }),
      );
      const allowlist = modelProviderAllowlist();
      const first = shared.find(({ provider }) => modelProviderAllowed(allowlist, provider));
      return first
        ? {
            provider: first.provider,
            modelId: first.modelId,
            credential: null,
            organizationConnectionId: first.id,
          }
        : null;
    },
  );
}

/** The member's main model and the connection that serves it, resolved as validation does. */
export async function resolveMemberMainModel(
  deps: { prisma: PrismaClient; secretStore: Pick<SecretStore, "load"> },
  scope: { userId: string; spaceId: string },
  /** The account's own model rather than what this Space applies. */
  requested?: SettingsScope,
  displayModelIds?: ConnectedModelResolution["displayModelIds"],
): Promise<MemberMainModel | null> {
  return (await resolveMainModelSettings(deps, scope, requested, displayModelIds)).main;
}

/** Keep the ordered backups from the same read that selected this turn's primary. */
export async function resolveMainModelSettings(
  deps: { prisma: PrismaClient; secretStore: Pick<SecretStore, "load"> },
  scope: { userId: string; spaceId: string },
  requested?: SettingsScope,
  displayModelIds?: ConnectedModelResolution["displayModelIds"],
): Promise<{ main: MemberMainModel | null; mainRole?: ModelRoleSettings }> {
  // An organization connection is chosen per Space.
  const organization =
    requested === "account" ? null : await memberOrganizationMainModel(deps.prisma, scope);
  if (organization) return { main: organization };
  const mainRole = await appliedModelRole(deps.prisma, scope, "main", requested);
  const { primary } = mainRole;
  if (!primary) {
    const main =
      requested === "account" ? null : await defaultOrganizationMainModel(deps.prisma, scope);
    return { main, mainRole };
  }
  const credential = primary.creditOfferingId
    ? null
    : await findConnectedModelCredential(
        deps.prisma,
        deps.secretStore,
        scope,
        primary.provider,
        primary.modelId,
        { credentialId: primary.credentialId, displayModelIds },
      );
  return { main: { ...primary, credential }, mainRole };
}

/** Select configuration without loading secrets or applying a runtime-specific fallback. */
export function selectConfiguredModel(input: {
  /** The bot's or the run's own model; null follows the main model. */
  override: ModelChoice | null;
  hostedProvider?: string;
  overrideCredential: ModelCredential;
  main: MemberMainModel | null;
  defaults: DeploymentModelDefaults;
}) {
  const { override: bot, overrideCredential, main } = input;
  const hasOverride = Boolean(bot?.modelProvider && usableModelId(bot.modelId));
  // A model runs on its own connection, or on the deployment's for its funded provider.
  const runnable = (
    provider: string | null | undefined,
    credential: ModelCredential,
    modelId?: string | null,
  ) =>
    Boolean(
      credential ||
        (provider &&
          input.hostedProvider &&
          (modelCreditOfferings()
            ? modelId && approvedModelCreditOffering(provider, modelId)
            : provider === input.hostedProvider)),
    );
  // The override provider, model and credential must win together.
  const useOverride = hasOverride && runnable(bot?.modelProvider, overrideCredential, bot?.modelId);
  const useMain =
    !useOverride &&
    main !== null &&
    (Boolean(main.credentialId || main.creditOfferingId || main.organizationConnectionId) ||
      runnable(main.provider, main.credential, main.modelId));
  const fallback = deploymentModelRole("main", input.defaults).primary;
  const selected = useOverride
    ? {
        provider: bot!.modelProvider!,
        id: usableModelId(bot!.modelId),
        credential: overrideCredential,
      }
    : useMain
      ? {
          provider: main.provider,
          id: main.modelId,
          credential: main.credential,
          connectionId: main.organizationConnectionId
            ? `${ORGANIZATION_MODEL_CONNECTION_PREFIX}${main.organizationConnectionId}`
            : modelRoleConnectionId(main),
        }
      : { provider: fallback?.provider, id: fallback?.modelId ?? null, credential: null };
  // The main model's effort belongs to that model, so an override of the same model keeps it.
  const mainThinking =
    main &&
    selected.id &&
    backupChoiceKey(main) ===
      backupChoiceKey({ provider: selected.provider ?? "", modelId: selected.id })
      ? (main.thinkingLevel ?? null)
      : null;
  return {
    ...selected,
    ...(useOverride && overrideCredential && overrideCredential.id === bot?.modelCredentialId
      ? { fixedPersonalConnection: true }
      : {}),
    // Preserve bot thinking for the main model; drop it for an unavailable override.
    thinkingLevel:
      hasOverride && !useOverride
        ? null
        : (((bot?.thinkingLevel ?? mainThinking) as AgentRunRequest["model"]["thinkingLevel"]) ??
          null),
  };
}
