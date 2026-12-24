import {
  findConnectedModelCredential,
  modelTakesPrecedence,
  parseModelSecret,
  probeOwnerCliModels,
  providerCatalogCache,
  readModelCredential,
  updateStoredModelSecret,
  withoutModelLock,
} from "@rakazo/adapters";
import type { Actor, SettingsScope } from "@rakazo/contracts";
import { usableModelId } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import { accountPreferencesChangesScope, runAsSystem } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { modelBotVisibility } from "../bots/model-pins.js";
import type { RouterDeps } from "../router.js";
import {
  modelConnectionTarget,
  probedThinkingLevels,
  releaseHeldModelRoutines,
} from "./model-credentials.js";

export function cliCatalog({ models }: Awaited<ReturnType<typeof probeOwnerCliModels>>) {
  return {
    enabledModelIds: models.map(({ id }) => id),
    modelThinkingLevels: probedThinkingLevels(models),
    modelLabels: Object.fromEntries(models.map(({ id, label }) => [id, label])),
  };
}

export async function refreshCliModels(
  deps: RouterDeps,
  actor: Actor,
  input: { provider: string; credentialId: string; scope?: SettingsScope },
  signal?: AbortSignal,
  probe = probeOwnerCliModels,
) {
  const { credentialId, provider } = input;
  const credential = await modelConnectionTarget(deps, actor, provider, credentialId);
  if (!credential) throw new ClientError("NOT_FOUND", "Connection not found");
  const row = await deps.prisma.secret.findFirst({
    where: { id: credential.secretId, userId: actor.userId, spaceId: null },
    select: { ciphertext: true },
  });
  if (!row) throw new ClientError("NOT_FOUND", "Connection not found");
  const secret = parseModelSecret(
    await readModelCredential(deps.secrets, row.ciphertext, credential.secretId, "refresh"),
  );
  if (secret.kind !== "cli" || !secret.profileId)
    throw new ClientError("BAD_REQUEST", "This connection has no personal CLI profile.");
  const previousIds = new Set([
    ...(secret.enabledModelIds ?? []),
    ...(secret.unresolvedModelIds ?? []),
  ]);
  const result = await probe(
    provider,
    actor.userId,
    secret.profileId,
    {
      prisma: deps.prisma,
      billingEnabled: deps.billing?.modelCreditsEnabled,
      ...deps.personalCli,
    },
    signal,
  ).catch((error: unknown) => {
    signal?.throwIfAborted();
    if (error instanceof ClientError) throw error;
    // CLI output and filesystem paths can contain private account data.
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
    getLogger().warn("Personal CLI model probe failed", {
      provider,
      cause: cause instanceof Error ? cause.name : "unknown",
      code: (cause as NodeJS.ErrnoException | null)?.code,
    });
    throw new ClientError(
      "BAD_REQUEST",
      "Could not refresh models from this CLI account.",
      "BAD_REQUEST",
      { cause: error },
    );
  });
  const catalog = cliCatalog(result);
  const ids = catalog.enabledModelIds;
  // Resolve against the proposed catalog before committing. A failed lookup can be
  // retried against the same previous list without losing unbound repair notices.
  const replacement = { credentialId, secret: { ...secret, ...catalog } };
  // Explicit pins remain broken until repaired. Unbound choices must have lost service here.
  const where = {
    space: { ...withoutModelLock, memberships: { some: { userId: actor.userId } } },
    modelProvider: provider,
    modelId: { notIn: ids },
  };
  const visibleBot = { archivedAt: null, ...modelBotVisibility(actor.userId) };
  const roleWhere = {
    userId: actor.userId,
    provider,
    modelId: { notIn: ids },
    creditOfferingId: null,
    OR: [{ credentialId }, { credentialId: null }],
  };
  const roleSelect = { role: true, position: true, modelId: true, credentialId: true } as const;
  const override = { setting: "models" };
  const [bots, routines, accountRoles, spaceRoles] = await runAsSystem(
    "list member's affected model assignments",
    () =>
      Promise.all([
        deps.prisma.bot.findMany({
          where: { ...where, ...visibleBot },
          select: { name: true, modelId: true, modelCredentialId: true },
        }),
        deps.prisma.routine.findMany({
          where: {
            userId: actor.userId,
            space: where.space,
            bot: visibleBot,
            OR: [
              { modelProvider: provider, modelId: where.modelId },
              {
                modelProvider: null,
                modelId: null,
                bot: { modelProvider: provider, modelId: where.modelId },
              },
            ],
          },
          select: {
            name: true,
            modelId: true,
            bot: { select: { modelId: true, modelCredentialId: true } },
          },
        }),
        deps.prisma.userModelRoleChoice.findMany({ where: roleWhere, select: roleSelect }),
        deps.prisma.spaceModelRoleChoice.findMany({
          where: {
            ...roleWhere,
            spaceMember: { settingOverrides: { some: override } },
          },
          select: {
            ...roleSelect,
            spaceMember: { select: { space: { select: { id: true, name: true } } } },
          },
        }),
      ]),
  );
  const names = new Set<string>();
  // Carry only still-unserved assignments forward, separately from the live catalog.
  const unresolved = new Set<string>();
  const selected = new Map<string, boolean>();
  async function usesConnection(modelId: string | null, bound?: string | null) {
    if (bound === credentialId) return true;
    if (!modelId || !previousIds.has(modelId)) return false;
    const key = JSON.stringify([modelId, bound]);
    if (!selected.has(key)) {
      const choice = await findConnectedModelCredential(
        deps.prisma,
        deps.secrets,
        actor,
        provider,
        modelId,
        { preferredCredentialId: bound, replacement },
      );
      selected.set(key, !choice || choice.id === credentialId);
    }
    if (selected.get(key)) unresolved.add(modelId);
    return selected.get(key);
  }
  for (const bot of bots)
    if (await usesConnection(bot.modelId, bot.modelCredentialId)) names.add(bot.name);
  for (const routine of routines) {
    const affected =
      routine.modelId === null
        ? await usesConnection(routine.bot.modelId, routine.bot.modelCredentialId)
        : await usesConnection(routine.modelId);
    if (affected) names.add(routine.name);
  }
  const lostMain: Prisma.SpaceMemberWhereInput[] = [];
  for (const choice of [
    ...spaceRoles,
    ...accountRoles.map((row) => ({ ...row, spaceMember: null })),
  ]) {
    if (!(await usesConnection(choice.modelId, choice.credentialId))) continue;
    const space = choice.spaceMember?.space;
    const scope = space?.name ?? "Account";
    if (choice.role === "main" && choice.position === 0) {
      lostMain.push(
        space
          ? { spaceId: space.id, settingOverrides: { some: override } }
          : { settingOverrides: { none: override } },
      );
    }
    const purpose =
      choice.role === "approval"
        ? "approval model"
        : choice.role === "computer"
          ? "computer model"
          : "main model";
    names.add(`${scope} · ${purpose}${choice.position ? ` (backup ${choice.position})` : ""}`);
  }
  if (lostMain.length) {
    const unpinned = { modelProvider: null, modelId: null };
    const followers = await runAsSystem(
      "list visible bots inheriting the member's main model",
      () =>
        deps.prisma.bot.findMany({
          where: {
            ...visibleBot,
            space: {
              ...withoutModelLock,
              memberships: {
                some: { userId: actor.userId, organizationModelConnectionId: null, OR: lostMain },
              },
            },
          },
          select: {
            name: true,
            modelProvider: true,
            modelId: true,
            modelCredentialId: true,
            routines: { where: { userId: actor.userId, ...unpinned }, select: { name: true } },
          },
        }),
    );
    const hosted = deps.billing?.modelCreditsEnabled ? deps.env.defaultProvider : undefined;
    for (const bot of followers) {
      const model = usableModelId(bot.modelId);
      if (bot.modelProvider && model) {
        if (modelTakesPrecedence(hosted, bot.modelProvider, null, model)) continue;
        const connected = await findConnectedModelCredential(
          deps.prisma,
          deps.secrets,
          actor,
          bot.modelProvider,
          model,
          { preferredCredentialId: bot.modelCredentialId, replacement },
        );
        if (connected) continue;
      }
      names.add(bot.name);
      for (const routine of bot.routines) names.add(routine.name);
    }
  }
  // Refresh only the snapshot. Reconnecting would rotate the secret, reorder preferences
  // and repair the main role before the member could see which choices need attention.
  const updated = await updateStoredModelSecret(
    deps.prisma,
    deps.secrets,
    actor,
    credential.secretId,
    (current, ciphertext) => {
      signal?.throwIfAborted();
      if (
        ciphertext !== row.ciphertext ||
        current.kind !== "cli" ||
        current.profileId !== secret.profileId
      )
        throw new ClientError("CONFLICT", "Connection changed. Refresh again.");
      return {
        ...current,
        ...catalog,
        unresolvedModelIds: unresolved.size ? [...unresolved] : undefined,
      };
    },
  );
  if (!updated) throw new ClientError("CONFLICT", "Connection changed. Refresh again.");
  (deps.providerCatalog ?? providerCatalogCache).invalidate(provider);
  releaseHeldModelRoutines(deps, actor);
  await bestEffort(
    "signal refreshed CLI models",
    deps.events?.publishSpaceChange?.(accountPreferencesChangesScope(actor.userId), "preferences"),
  );
  return { affectedNames: [...names].sort() };
}
