import type {
  MediaModelRole,
  ModelRole,
  ModelRoleChoice,
  ModelRoleSettings,
  ReplaceModelFallback,
  SettingsScope,
} from "@rakazo/contracts";
import {
  backupChoiceKey,
  canAddModelRoleChoice,
  canonicalPiProviderId,
  modelRoleChoiceKey,
  ThinkingLevelSchema,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";
import { cachedRead } from "../database/read-cache.js";
import { runAsSystemInTransaction } from "../database/row-security.js";
import { withTransactionRetry } from "../database/transaction-retry.js";
import { lockSpaceSettings, settingsTarget } from "../spaces/space-settings.js";
import { personalModelIn } from "./model-credentials.js";

type Scope = { userId: string; spaceId: string };
/** A model role, or a media one, which keeps only a primary. */
type StoredRole = ModelRole | MediaModelRole;
/** Which copy of a member's model roles a call acts on: the account's or the Space's override. */
export type ModelRoleTarget = Scope & { scope: SettingsScope };
export type ModelRoleWriteTarget = Scope & {
  scope?: SettingsScope;
  requireActiveOverride?: boolean;
};
type ModelRoleUpdate = Partial<ModelRoleSettings> & { replaceFallback?: ReplaceModelFallback };
type RoleClient = Pick<PrismaClient, "spaceModelRoleChoice" | "userModelRoleChoice">;
type StoredChoice = {
  role: string;
  position: number;
  provider: string;
  modelId: string;
  thinkingLevel: string | null;
  credentialId: string | null;
  creditOfferingId?: string | null;
};
type RoleOwner = { userId: string; spaceId?: string };
/** The columns both copies share; the Space's rows are also keyed by its id. */
type RoleRows = {
  findMany(args: {
    where: RoleOwner & { role?: string | { in: string[] } };
    orderBy: Array<{ role: "asc" } | { position: "asc" }>;
    select: Record<keyof StoredChoice, true>;
  }): Promise<StoredChoice[]>;
  deleteMany(args: { where: RoleOwner & { role: string } }): Promise<unknown>;
  createMany(args: { data: Array<StoredChoice & RoleOwner> }): Promise<unknown>;
};
const storedChoice = {
  role: true,
  position: true,
  provider: true,
  modelId: true,
  thinkingLevel: true,
  credentialId: true,
  creditOfferingId: true,
} as const;

function roleChoice(row: StoredChoice): ModelRoleChoice {
  const thinkingLevel = ThinkingLevelSchema.safeParse(row.thinkingLevel);
  return {
    provider: row.provider,
    modelId: row.modelId,
    ...(thinkingLevel.success ? { thinkingLevel: thinkingLevel.data } : {}),
    ...(row.creditOfferingId ? { creditOfferingId: row.creditOfferingId } : {}),
    ...(row.credentialId ? { credentialId: row.credentialId } : {}),
  };
}

function roleRows(prisma: RoleClient, target: ModelRoleTarget) {
  return target.scope === "space"
    ? {
        table: prisma.spaceModelRoleChoice as unknown as RoleRows,
        owner: { userId: target.userId, spaceId: target.spaceId },
      }
    : {
        table: prisma.userModelRoleChoice as unknown as RoleRows,
        owner: { userId: target.userId },
      };
}

/**
 * The copy of the member's models a call acts on: the one `requested` names, else the
 * Space's own when it overrides them, else the account's.
 */
export async function modelRoleTarget(
  prisma: Pick<PrismaClient, "spaceSettingOverride">,
  scope: Scope,
  requested?: SettingsScope,
): Promise<ModelRoleTarget> {
  return {
    userId: scope.userId,
    spaceId: scope.spaceId,
    scope: await settingsTarget(prisma, scope, "models", requested),
  };
}

/** The member's ordered models for a purpose as they apply in the Space, or in `requested`. */
export async function appliedModelRole(
  prisma: RoleClient & Pick<PrismaClient, "spaceSettingOverride">,
  scope: Scope,
  role: StoredRole,
  requested?: SettingsScope,
): Promise<ModelRoleSettings> {
  return cachedRead(
    prisma,
    `appliedModelRole:${scope.spaceId}:${scope.userId}:${role}:${requested ?? ""}`,
    async () => {
      const target = await modelRoleTarget(prisma, scope, requested);
      return visibleModelRole(prisma, target, role);
    },
  );
}

function visibleChoices(target: ModelRoleTarget) {
  // Keep account settings intact for other organizations. Managed choices have no personal key.
  return { OR: [{ credentialId: null }, { credential: personalModelIn(target) }] };
}

function visibleModelRole(prisma: RoleClient, target: ModelRoleTarget, role: StoredRole) {
  const { table, owner } = roleRows(prisma, target);
  return readModelRole(table, { ...owner, role, ...visibleChoices(target) });
}

/** Read the member's saved destinations for media routing. */
export async function mediaModelPrimaries(
  prisma: RoleClient & Pick<PrismaClient, "spaceSettingOverride">,
  scope: Scope,
) {
  const target = await modelRoleTarget(prisma, scope);
  const { table, owner } = roleRows(prisma, target);
  const where = {
    ...owner,
    // Keep a blocked image choice so routing can refuse a hosted fallback. The adapter
    // checks which connections are allowed separately before loading any credential.
    OR: [{ role: "image" }, ...visibleChoices(target).OR],
    position: 0,
    role: { in: ["main", "image", "video"] },
  };
  const rows = await table.findMany({ where, orderBy: [{ role: "asc" }], select: storedChoice });
  const primary = (role: string) => {
    const row = rows.find((choice) => choice.role === role);
    return row ? roleChoice(row) : null;
  };
  return { main: primary("main"), image: primary("image"), video: primary("video") };
}

/** The member's own ordered models for a purpose; empty when the deployment's defaults apply. */
export async function getModelRole(
  prisma: RoleClient,
  target: ModelRoleTarget,
  role: StoredRole,
): Promise<ModelRoleSettings> {
  const { table, owner } = roleRows(prisma, target);
  return readModelRole(table, { ...owner, role });
}

async function readModelRole(
  table: RoleRows,
  where: RoleOwner & { role: StoredRole },
): Promise<ModelRoleSettings> {
  const rows = await table.findMany({
    where,
    orderBy: [{ position: "asc" }],
    select: storedChoice,
  });
  const primary = rows.find((row) => row.position === 0);
  return {
    primary: primary ? roleChoice(primary) : null,
    backups: rows.filter((row) => row.position > 0).map(roleChoice),
  };
}

/** Every purpose's models in one copy, each purpose's in order. */
export async function listModelRoleChoices(
  prisma: RoleClient,
  target: ModelRoleTarget,
): Promise<Array<ModelRoleChoice & { role: string; position: number }>> {
  const { table, owner } = roleRows(prisma, target);
  const rows = await table.findMany({
    where: owner,
    orderBy: [{ role: "asc" }, { position: "asc" }],
    select: storedChoice,
  });
  return rows.map((row) => ({ ...roleChoice(row), role: row.role, position: row.position }));
}

/**
 * Saves a purpose's list to the copy `target.scope` names, or, when it names none, to the
 * copy that applies in the Space at the moment of the save.
 */
export async function updateModelRole(
  prisma: PrismaClient,
  target: ModelRoleWriteTarget,
  role: StoredRole,
  patch: ModelRoleUpdate,
  checkMain?: (
    tx: Prisma.TransactionClient,
    target: ModelRoleTarget,
    primary: ModelRoleChoice,
  ) => Promise<void>,
): Promise<ModelRoleSettings> {
  return withTransactionRetry(() =>
    prisma.$transaction(
      async (tx) => {
        await lockSpaceSettings(tx, target);
        const resolved = await modelRoleTarget(
          tx,
          { userId: target.userId, spaceId: target.spaceId },
          target.scope,
        );
        if (
          resolved.scope === "space" &&
          target.requireActiveOverride &&
          (await settingsTarget(tx, target, "models")) !== "space"
        )
          throw new ClientError(
            "CONFLICT",
            "Turn on model customization for this Space before saving.",
          );
        // The account's list is shared by every Space, so its saves also queue on the user.
        // At ReadCommitted, the rewrite after these locks observes the previous writer's list.
        if (resolved.scope === "account") {
          const users = await tx.$queryRaw<Array<{ locked: number }>>`
            SELECT 1 AS locked FROM "user" WHERE "id" = ${target.userId} FOR UPDATE
          `;
          if (users.length !== 1) throw new Error("Model settings owner not found");
        }
        if (role === "main" && patch.primary) await checkMain?.(tx, resolved, patch.primary);
        const saved = await writeModelRole(tx, resolved, role, patch);
        // A main model chosen for the list this Space runs replaces its organization model.
        if (
          role === "main" &&
          patch.primary !== undefined &&
          (target.scope === undefined ||
            (await settingsTarget(tx, target, "models")) === resolved.scope)
        )
          await runAsSystemInTransaction(tx, "replace a Space's organization model", () =>
            tx.spaceMember.updateMany({
              where: {
                spaceId: target.spaceId,
                userId: target.userId,
                organizationModelConnectionId: { not: null },
              },
              data: {
                organizationModelConnectionId: null,
                organizationModelProvider: null,
                organizationModelId: null,
              },
            }),
          );
        return saved;
      },
      // A main choice and a concurrent inherited trigger read each other's rows.
      {
        isolationLevel:
          role === "main" && patch.primary && checkMain
            ? Prisma.TransactionIsolationLevel.Serializable
            : Prisma.TransactionIsolationLevel.ReadCommitted,
      },
    ),
  );
}

/**
 * Rewrites a purpose's ordered list inside the caller's transaction. A choice without a
 * thinking level keeps the one its model already had, so reordering never resets effort.
 */
export async function writeModelRole(
  tx: RoleClient,
  target: ModelRoleTarget,
  role: StoredRole,
  patch: ModelRoleUpdate,
): Promise<ModelRoleSettings> {
  const { table, owner } = roleRows(tx, target);
  const stored = await getModelRole(tx, target, role);
  const current =
    stored.primary?.credentialId || stored.backups.some((item) => item.credentialId)
      ? await visibleModelRole(tx, target, role)
      : stored;
  const saved = [...(current.primary ? [current.primary] : []), ...current.backups];
  let requestedBackups = patch.backups ?? current.backups;
  let replacementIndex = -1;
  if (patch.replaceFallback) {
    const { key, choice } = patch.replaceFallback;
    replacementIndex = current.backups.findIndex((item) => modelRoleChoiceKey(item) === key);
    if (replacementIndex < 0)
      throw new ClientError("CONFLICT", "This fallback changed. Open the picker again.");
    const others = [
      ...(current.primary ? [current.primary] : []),
      ...current.backups.filter((_, index) => index !== replacementIndex),
    ];
    if (modelRoleChoiceKey(choice) === key || !canAddModelRoleChoice(choice, others))
      throw new ClientError("CONFLICT", "This model is already in the list.");
    requestedBackups = current.backups.map((item, index) =>
      index === replacementIndex ? choice : item,
    );
  }
  // The same row first, then the same model on another connection.
  const savedThinking = (choice: ModelRoleChoice) =>
    (
      saved.find((item) => modelRoleChoiceKey(item) === modelRoleChoiceKey(choice)) ??
      saved.find((item) => backupChoiceKey(item) === backupChoiceKey(choice))
    )?.thinkingLevel ?? null;
  // Apps that predate connections send rows without one; a row keeps the connection its
  // model already ran on when only one connection did.
  const savedConnection = (choice: ModelRoleChoice) => {
    const owners = saved.filter((item) => backupChoiceKey(item) === backupChoiceKey(choice));
    return owners.length === 1 ? owners[0]!.credentialId : undefined;
  };
  const withThinking = (choice: ModelRoleChoice, useSavedConnection = true): ModelRoleChoice => {
    const credentialId = choice.creditOfferingId
      ? undefined
      : (choice.credentialId ?? (useSavedConnection ? savedConnection(choice) : undefined));
    const creditOfferingId = choice.creditOfferingId;
    return {
      ...choice,
      ...(creditOfferingId ? { creditOfferingId } : {}),
      provider: canonicalPiProviderId(choice.provider),
      ...(credentialId ? { credentialId } : {}),
      thinkingLevel:
        choice.thinkingLevel !== undefined ? choice.thinkingLevel : savedThinking(choice),
    };
  };
  const primary =
    patch.primary === undefined ? current.primary : patch.primary && withThinking(patch.primary);
  // The primary already runs first, so a matching fallback would never be tried.
  const backups = requestedBackups
    .map((choice, index) => withThinking(choice, index !== replacementIndex))
    .filter(
      (backup, index, list) =>
        (!primary || modelRoleChoiceKey(backup) !== modelRoleChoiceKey(primary)) &&
        list.findIndex((item) => modelRoleChoiceKey(item) === modelRoleChoiceKey(backup)) === index,
    );
  // Editing visible fallbacks must leave other Spaces' hidden connections intact.
  for (const [index, item] of stored.backups.entries()) {
    if (
      item.credentialId &&
      !current.backups.some((row) => modelRoleChoiceKey(row) === modelRoleChoiceKey(item))
    )
      backups.splice(index, 0, item);
  }
  const storedPrimary = patch.primary === undefined ? stored.primary : primary;
  await table.deleteMany({ where: { ...owner, role } });
  await table.createMany({
    data: [
      ...(storedPrimary ? [{ ...storedPrimary, position: 0 }] : []),
      ...backups.map((backup, index) => ({ ...backup, position: index + 1 })),
    ].map((row) => ({
      ...owner,
      role,
      position: row.position,
      provider: row.provider,
      modelId: row.modelId,
      thinkingLevel: row.thinkingLevel ?? null,
      credentialId: row.credentialId ?? null,
      creditOfferingId: row.creditOfferingId ?? null,
    })),
  });
  return visibleModelRole(tx, target, role);
}
