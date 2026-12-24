import type { AgentRunRequest, SecretStore } from "@rakazo/adapter-kit";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type {
  ModelRole,
  ModelRoleChoice,
  ModelRoleSettings,
  SettingsScope,
} from "@rakazo/contracts";
import {
  backupChoiceKey,
  modelRoleConnectionId,
  storedPiProviderIds,
  usableModelId,
} from "@rakazo/contracts";
import { ClientError, isRecord } from "@rakazo/core";
import type { ModelRoleTarget, PrismaClient } from "@rakazo/db";
import {
  appliedModelRole,
  cachedRead,
  getModelRole,
  holdsUnspentCreditGrant,
  lockSpacePolicy,
  modelRoleTarget,
  organizationForMember,
  organizationModelConnectionIn,
  Prisma,
  readSpacePolicy,
  runAsSystem,
  runAsSystemInTransaction,
  runAsTenant,
  withTransactionRetry,
} from "@rakazo/db";
import {
  isAutoReviewCheckerConfigured,
  resolveAutoReviewChecker,
} from "../approvals/auto-review.js";
import {
  hasOwnerCliProfiles,
  inboundModelRefusal,
  ownerCliProfilesEnabled,
} from "../cli-models/agent-clis.js";
import { modelCreditBillingEnabled } from "../model-credits/billing-enabled.js";
import {
  approvedModelCreditOffering,
  cheapestModelCreditOffering,
  modelCreditOfferings,
} from "../model-credits/offerings.js";
import type { SavedDeploymentModel } from "./deployment-model.js";
import { adminDeploymentModel, resolveDeploymentModel } from "./deployment-model.js";
import { modelProviderDefinition } from "./model-provider-registry.js";
import type { ConnectedModelResolution, ModelChoice, ModelCredential } from "./model-selection.js";
import {
  findConnectedModelCredential,
  UnavailableModelForAuthError,
  validateCompatibleModel,
  validateConnectedModelChoice,
} from "./model-selection.js";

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
  return runAsSystem("authorize the selected organization model", () =>
    prisma.organizationModelConnection.findFirst({
      where: { id, provider, modelId, ...organizationModelConnectionIn(scope, id) },
      select: { ciphertext: true, secretId: true, supportsImages: true },
    }),
  );
}

/** The member's explicit organization selection, before checking connection access. */
export async function memberOrganizationMainModel(
  prisma: Pick<PrismaClient, "spaceMember">,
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

/** A shared bot brings its model choice, but the connection belongs to the run's member. */
async function connectedInboundProviders(tx: Prisma.TransactionClient, userId: string) {
  const credentials = await tx.userModelCredential.findMany({
    where: { userId },
    select: { provider: true },
    distinct: ["provider"],
  });
  return credentials.flatMap(({ provider }) =>
    inboundModelRefusal(provider) ? [] : storedPiProviderIds(provider),
  );
}

async function botsUsingMain(tx: Prisma.TransactionClient, userId: string) {
  const connected = await connectedInboundProviders(tx, userId);
  return {
    archivedAt: null,
    OR: [{ modelProvider: null }, { modelProvider: { notIn: connected } }],
  };
}

/** Check the same Space and account precedence as a turn without loading any secrets. */
export async function inboundRoutineModelRefusal(
  prisma: Prisma.TransactionClient,
  scope: { userId: string; spaceId: string },
  provider?: string | null,
) {
  if (!ownerCliProfilesEnabled()) return;
  // Another member can resume a shared routine. Its owner's settings are private to that tenant.
  return runAsTenant(scope, async () => {
    const locked = (await readSpacePolicy(prisma, scope.spaceId)).model;
    if (locked) return inboundModelRefusal(locked.provider);
    const direct = inboundModelRefusal(provider);
    if (direct) return direct;
    if (await memberOrganizationMainModel(prisma, scope)) return;
    const { primary } = await appliedModelRole(prisma, scope, "main");
    if (primary?.creditOfferingId) return;
    const refusal = inboundModelRefusal(primary?.provider);
    if (!provider || !refusal) return refusal;
    if (!(await connectedInboundProviders(prisma, scope.userId)).includes(provider)) return refusal;
  });
}

/** Even an explicit provider can be hidden by a Space lock until the trigger is saved. */
export async function saveInboundTrigger<T>(
  prisma: PrismaClient,
  owner: { spaceId: string; botId: string; userId: string; modelProvider?: string | null } | null,
  write: (tx: Prisma.TransactionClient) => Promise<T>,
  needsTransaction = false,
): Promise<T> {
  if (!owner || !ownerCliProfilesEnabled())
    return needsTransaction ? prisma.$transaction(write) : write(prisma);
  const { botId, spaceId, userId } = owner;
  return withTransactionRetry(() =>
    prisma.$transaction(
      async (tx) => {
        await lockSpacePolicy(tx, spaceId);
        await runAsSystemInTransaction(
          tx,
          "check the effective model of the member who owns the trigger",
          async () => {
            const [bot] = await tx.$queryRaw<Array<{ modelProvider: string | null }>>`
              SELECT b."modelProvider" FROM bots b
              JOIN space_members sm ON sm."spaceId" = b."spaceId" AND sm."userId" = ${userId}
              JOIN "user" u ON u.id = sm."userId"
              WHERE b.id = ${botId} AND b."spaceId" = ${spaceId} AND b."archivedAt" IS NULL
              FOR SHARE OF b, sm, u`;
            if (!bot) throw new ClientError("NOT_FOUND", "Bot not found.");
            const refusal = await inboundRoutineModelRefusal(
              tx,
              { spaceId, userId },
              owner.modelProvider ?? bot.modelProvider,
            );
            if (refusal) throw new ClientError("BAD_REQUEST", refusal);
          },
        );
        return write(tx);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
}

// Only a shared bot's creator can link a chat identity. Other triggers remain
// reachable independently, including on routines that also listen to chat.
function activeInbound(userId?: string) {
  return {
    active: true,
    OR: [
      { NOT: { spaceEvents: { equals: [] } } },
      { subscriptions: { array_contains: [{ kind: "app" }] } },
      { webhookEnabled: true },
      { githubEnabled: true },
      {
        messageProvider: { not: null },
        ...(userId ? { bot: { OR: [{ userId }, { conversationMode: "private" }] } } : {}),
      },
      { emailSenders: { not: null } },
    ],
  } satisfies Prisma.RoutineWhereInput;
}

// When checking multiple owners, compare the routine and bot owners before
// deduplicating. An unreachable chat can share a model with a live webhook.
async function spaceInboundChoices(
  tx: Prisma.TransactionClient,
  spaceId: string,
  filter: Prisma.RoutineWhereInput = {},
) {
  const choices = await tx.routine.findMany({
    where: {
      ...activeInbound(),
      spaceId,
      bot: { archivedAt: null },
      ...filter,
    },
    select: {
      userId: true,
      modelProvider: true,
      modelId: true,
      messageProvider: true,
      spaceEvents: true,
      subscriptions: true,
      webhookEnabled: true,
      githubEnabled: true,
      emailSenders: true,
      bot: { select: { modelProvider: true, userId: true, conversationMode: true } },
    },
  });
  return choices.filter(
    (row) =>
      !row.messageProvider ||
      (Array.isArray(row.spaceEvents) && row.spaceEvents.length > 0) ||
      (Array.isArray(row.subscriptions) &&
        row.subscriptions.some((sub) => isRecord(sub) && sub.kind === "app")) ||
      row.webhookEnabled ||
      row.githubEnabled ||
      row.emailSenders != null ||
      row.bot.conversationMode === "private" ||
      row.bot.userId === row.userId,
  );
}

export const withoutModelLock = {
  OR: [{ policy: null }, { policy: { modelProvider: null } }, { policy: { modelId: null } }],
} satisfies Prisma.SpaceWhereInput;

/** A new personal login can take over unpinned choices. A reconnect can also
 * change the account behind a bot pinned to the connection being replaced. */
export async function assertInboundCliReplacement(
  tx: Prisma.TransactionClient,
  userId: string,
  credentialId: string | undefined,
  provider: string,
) {
  const refusal = inboundModelRefusal(provider);
  if (!refusal) return;
  const pinned = await runAsSystemInTransaction(
    tx,
    "check the member's inbound bot connections across Spaces",
    () =>
      tx.routine.findFirst({
        where: {
          ...activeInbound(userId),
          userId,
          bot: { archivedAt: null },
          AND: {
            OR: [
              { modelProvider: provider },
              ...(credentialId
                ? [{ modelProvider: null, bot: { modelCredentialId: credentialId } }]
                : []),
              {
                modelProvider: null,
                bot: {
                  modelProvider: provider,
                  // A teammate's preferred connection cannot pin this member's account.
                  OR: [
                    { modelCredentialId: null },
                    { modelCredential: { userId: { not: userId } } },
                  ],
                },
              },
            ],
          },
          space: {
            memberships: { some: { userId } },
            ...withoutModelLock,
          },
        },
        select: { id: true },
      }),
  );
  if (pinned) throw new ClientError("BAD_REQUEST", refusal);
}

async function checkInboundChoices(
  tx: Prisma.TransactionClient,
  spaceId: string,
  choices: Awaited<ReturnType<typeof spaceInboundChoices>>,
) {
  const checked = new Set<string>();
  for (const { userId, modelProvider, bot } of choices) {
    const key = JSON.stringify([userId, modelProvider ?? bot.modelProvider]);
    if (checked.has(key)) continue;
    checked.add(key);
    const refusal = await inboundRoutineModelRefusal(
      tx,
      { spaceId, userId },
      modelProvider ?? bot.modelProvider,
    );
    if (refusal) throw new ClientError("BAD_REQUEST", refusal);
  }
}

/** Removing a policy exposes both explicit routine choices and inherited defaults. */
export async function assertUnlockedInboundModels(
  tx: Prisma.TransactionClient,
  spaceId: string,
  secrets: Pick<SecretStore, "load">,
  resolution: Pick<ConnectedModelResolution, "hostedProvider" | "codexCatalog"> = {},
) {
  if (!ownerCliProfilesEnabled()) return;
  await runAsSystemInTransaction(
    tx,
    "check active inbound routines across the unlocked Space",
    async () => {
      const choices = await spaceInboundChoices(tx, spaceId);
      await checkInboundChoices(tx, spaceId, choices);
      const checked = new Set<string>();
      const options = { ...resolution, reads: new Map() };
      for (const { userId, modelProvider, modelId } of choices) {
        if (!modelProvider || !modelId) continue;
        const key = JSON.stringify([userId, modelProvider, modelId]);
        if (checked.has(key)) continue;
        checked.add(key);
        const actor = { userId, spaceId };
        const refusal = await runAsTenant(actor, () =>
          validateConnectedModelChoice(tx, secrets, actor, modelProvider, modelId, options),
        );
        if (refusal) throw new ClientError("BAD_REQUEST", refusal);
      }
    },
  );
}

/** A shared bot can have inbound routines owned by different members. */
export async function assertInboundBotModel(
  tx: Prisma.TransactionClient,
  bot: { spaceId: string; botId: string },
  provider: string | null | undefined,
) {
  if (!ownerCliProfilesEnabled()) return;
  const { spaceId, botId } = bot;
  await runAsSystemInTransaction(
    tx,
    "check the members whose inbound routines follow this bot",
    async () => {
      // A tool may change the bot without having taken the editor's row lock.
      await tx.$queryRaw`SELECT id FROM bots WHERE id = ${botId} AND "spaceId" = ${spaceId} FOR UPDATE`;
      if (provider === undefined) {
        // Switching to private makes teammates' chat triggers reachable, even pinned ones.
        const chats = await spaceInboundChoices(tx, spaceId, {
          botId,
          messageProvider: { not: null },
        });
        return checkInboundChoices(
          tx,
          spaceId,
          chats.filter((row) => row.bot.userId !== row.userId),
        );
      }
      const choices = await spaceInboundChoices(tx, spaceId, { botId, modelProvider: null });
      for (const userId of new Set(choices.map((row) => row.userId))) {
        const refusal = await inboundRoutineModelRefusal(tx, { spaceId, userId }, provider);
        if (refusal) throw new ClientError("BAD_REQUEST", refusal);
      }
    },
  );
}

/** Only Spaces using this copy of the member's models inherit the new primary. */
export async function assertInboundMainModel(
  tx: Prisma.TransactionClient,
  target: ModelRoleTarget,
  primary: ModelRoleChoice,
  replaceOrganization = false,
) {
  const refusal = !primary.creditOfferingId && inboundModelRefusal(primary.provider);
  if (!refusal) return;
  const { userId, spaceId, scope } = target;
  const override = { setting: "models" };
  const bot = await botsUsingMain(tx, userId);
  const routines = await runAsSystemInTransaction(
    tx,
    "check active triggers using the member's main model across Spaces",
    () =>
      tx.routine.findMany({
        where: {
          ...activeInbound(userId),
          modelProvider: null,
          userId,
          ...(scope === "space" ? { spaceId } : {}),
          bot,
          space: {
            ...withoutModelLock,
            memberships: {
              some: {
                userId,
                settingOverrides: scope === "space" ? { some: override } : { none: override },
                OR: [
                  { organizationModelConnectionId: null },
                  ...(replaceOrganization ? [{ spaceId }] : []),
                ],
              },
            },
          },
        },
        select: { id: true },
        take: 1,
      }),
  );
  if (routines.length) throw new ClientError("BAD_REQUEST", refusal);
}

/** Protect active event pins and inherited choices against the connections remaining after removal. */
export async function assertInboundDisconnect(
  tx: Prisma.TransactionClient,
  userId: string,
  provider: string,
  billingEnabled?: boolean,
  remainingEndpoints?: Pick<SecretStore, "load">,
) {
  if (!ownerCliProfilesEnabled() || inboundModelRefusal(provider)) return;
  await runAsSystemInTransaction(
    tx,
    "check the member's inbound overrides across Spaces",
    async () => {
      const providers = { in: storedPiProviderIds(provider) };
      const choices = await tx.routine.findMany({
        where: {
          ...activeInbound(userId),
          userId,
          space: { ...withoutModelLock, memberships: { some: { userId } } },
          bot: { archivedAt: null },
          AND: [
            {
              OR: [
                { modelProvider: providers, modelId: { not: null } },
                { modelProvider: null, bot: { modelProvider: providers } },
              ],
            },
          ],
        },
        distinct: ["botId", "modelId", "modelProvider"],
        select: {
          spaceId: true,
          modelId: true,
          modelProvider: true,
          bot: { select: { modelId: true } },
        },
      });
      // An explicit event pin cannot fall back to the member's main model.
      const pins: string[] = [];
      const resolution: ConnectedModelResolution = { reads: new Map() };
      for (const choice of choices) {
        const { spaceId, modelProvider, bot } = choice;
        // With no endpoints the bot can fall back to the member's main model below.
        const modelId = modelProvider ? choice.modelId : remainingEndpoints && bot.modelId;
        if (!modelId) continue;
        if (remainingEndpoints) {
          const actor = { spaceId, userId };
          const credential = await findConnectedModelCredential(
            tx,
            remainingEndpoints,
            actor,
            provider,
            modelId,
            resolution,
          );
          if (
            credential &&
            !(await validateCompatibleModel(
              tx,
              remainingEndpoints,
              actor,
              provider,
              modelId,
              credential,
              resolution,
            ))
          )
            continue;
        }
        pins.push(modelId);
      }
      if (pins.length) {
        const credits = await modelCreditBillingEnabled({ prisma: tx, billingEnabled });
        if (
          !credits ||
          (modelCreditOfferings()
            ? pins.some((id) => !approvedModelCreditOffering(provider, id))
            : provider !== resolveDeploymentModel().provider)
        )
          throw new ClientError(
            "BAD_REQUEST",
            "Change or pause active inbound routines using this provider before disconnecting.",
          );
      }
      if (remainingEndpoints) return;
      for (const { spaceId, modelProvider } of choices) {
        if (modelProvider) continue;
        const refusal = await inboundRoutineModelRefusal(tx, { spaceId, userId });
        if (refusal) throw new ClientError("BAD_REQUEST", refusal);
      }
    },
  );
}

/** Dropping a Space or organization choice can expose an existing personal default. */
export async function assertInheritedInboundModel(
  tx: Prisma.TransactionClient,
  owner: { spaceId: string; userId: string },
) {
  const refusal = await inboundRoutineModelRefusal(tx, owner);
  if (!refusal) return;
  const follows = await tx.routine.findFirst({
    where: {
      ...activeInbound(owner.userId),
      modelProvider: null,
      userId: owner.userId,
      spaceId: owner.spaceId,
      bot: await botsUsingMain(tx, owner.userId),
    },
    select: { id: true },
  });
  if (follows) throw new ClientError("BAD_REQUEST", refusal);
}

/** The member's main model and the connection that serves it, resolved as validation does. */
export async function resolveMemberMainModel(
  deps: { prisma: PrismaClient; secretStore: Pick<SecretStore, "load"> },
  scope: { userId: string; spaceId: string },
  /** The account's own model rather than what this Space applies. */
  requested?: SettingsScope,
  displayDetails?: ConnectedModelResolution["displayDetails"],
): Promise<MemberMainModel | null> {
  return (await resolveMainModelSettings(deps, scope, requested, displayDetails)).main;
}

/** Keep the ordered backups from the same read that selected this turn's primary. */
export async function resolveMainModelSettings(
  deps: { prisma: PrismaClient; secretStore: Pick<SecretStore, "load"> },
  scope: { userId: string; spaceId: string },
  requested?: SettingsScope,
  displayDetails?: ConnectedModelResolution["displayDetails"],
): Promise<{ main: MemberMainModel | null; mainRole?: ModelRoleSettings }> {
  // An organization connection is chosen per Space.
  const organization =
    requested === "account" ? null : await memberOrganizationMainModel(deps.prisma, scope);
  if (organization) return { main: organization };
  const mainRole = await appliedModelRole(deps.prisma, scope, "main", requested);
  const { primary } = mainRole;
  if (!primary) return { main: null, mainRole };
  const credential = primary.creditOfferingId
    ? null
    : await findConnectedModelCredential(
        deps.prisma,
        deps.secretStore,
        scope,
        primary.provider,
        primary.modelId,
        { credentialId: primary.credentialId, displayDetails },
      );
  return { main: { ...primary, credential }, mainRole };
}

// A personal CLI choice still wins when disconnected. It cannot fall through to another model.
export function modelTakesPrecedence(
  hostedProvider: string | undefined,
  provider: string | null | undefined,
  credential: ModelCredential,
  modelId?: string | null,
) {
  if (credential) return true;
  if (!provider) return false;
  if (hasOwnerCliProfiles(provider)) return true;
  return Boolean(
    hostedProvider &&
      (modelCreditOfferings()
        ? modelId && approvedModelCreditOffering(provider, modelId)
        : provider === hostedProvider),
  );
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
  // The override provider, model and credential must win together.
  const useOverride =
    hasOverride &&
    modelTakesPrecedence(
      input.hostedProvider,
      bot?.modelProvider,
      overrideCredential,
      bot?.modelId,
    );
  const useMain =
    !useOverride &&
    main !== null &&
    (Boolean(main.credentialId || main.creditOfferingId || main.organizationConnectionId) ||
      modelTakesPrecedence(input.hostedProvider, main.provider, main.credential, main.modelId));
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
  const personalCli =
    (useOverride || useMain) && selected.provider && hasOwnerCliProfiles(selected.provider);
  // Availability checks can skip this choice without dropping other bots' consent recipients.
  if (personalCli && !selected.credential)
    return {
      provider: undefined,
      id: null,
      credential: null,
      thinkingLevel: null,
      connectionId: undefined,
      fixedPersonalConnection: undefined,
      missingCliConnection: true as const,
    };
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
    ...(personalCli ||
    (useOverride && overrideCredential && overrideCredential.id === bot?.modelCredentialId)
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

/** An executing turn must stop before runtime defaults or backups can replace a personal choice. */
export function requireConfiguredModel(input: Parameters<typeof selectConfiguredModel>[0]) {
  const selected = selectConfiguredModel(input);
  if (selected.missingCliConnection)
    throw new UnavailableModelForAuthError("Connect your CLI account before running this bot.");
  return selected;
}
