import type { CodexLiveCatalog } from "@rakazo/adapters";
import {
  findConnectedModelCredential,
  parseModelSecret,
  probeOwnerCliModels,
  serializeModelSecret,
} from "@rakazo/adapters";
import type { Actor, SettingsScope } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { accountPreferencesChangesScope, runAsSystem } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { RouterDeps } from "../router.js";
import { modelConnectionTarget, persistModelCredential } from "./model-credentials.js";

export async function refreshCliModels(
  deps: RouterDeps,
  catalog: CodexLiveCatalog,
  actor: Actor,
  input: { provider: string; credentialId: string; scope?: SettingsScope },
  signal?: AbortSignal,
) {
  const { credentialId, provider } = input;
  const credential = await modelConnectionTarget(deps, actor, provider, credentialId);
  if (!credential) throw new ClientError("NOT_FOUND", "Connection not found");
  const row = await deps.prisma.secret.findFirstOrThrow({
    where: { id: credential.secretId, userId: actor.userId, spaceId: null },
    select: { ciphertext: true },
  });
  const secret = parseModelSecret(await deps.secrets.load(row.ciphertext, credential.secretId));
  if (secret.kind !== "cli" || !secret.profileId)
    throw new ClientError("BAD_REQUEST", "This connection has no personal CLI profile.");
  const result = await probeOwnerCliModels(
    provider,
    actor.userId,
    secret.profileId,
    {
      prisma: deps.prisma,
      billingEnabled: deps.billing?.modelCreditsEnabled,
      ...deps.personalCli,
    },
    signal,
  ).catch(() => {
    throw new ClientError("BAD_REQUEST", "Could not refresh models from this CLI account.");
  });
  const ids = result.models.map((model) => model.id);
  const preference = await deps.prisma.userModelPreference.findUnique({
    where: { userId_credentialId: { userId: actor.userId, credentialId } },
    select: { modelId: true, thinkingLevel: true },
  });
  const modelId =
    [preference?.modelId, result.defaultModelId].find(
      (id): id is string => !!id && ids.includes(id),
    ) ?? ids[0];
  if (!modelId) throw new ClientError("BAD_REQUEST", "This CLI account returned no models.");
  await persistModelCredential(
    deps,
    actor,
    {
      ...input,
      plaintext: serializeModelSecret({
        ...secret,
        enabledModelIds: ids,
        modelLabels: Object.fromEntries(result.models.map((model) => [model.id, model.label])),
      }),
      modelId,
      thinkingLevel: preference?.modelId === modelId ? preference.thinkingLevel : null,
      expectedSecret: { id: credential.secretId, ciphertext: row.ciphertext },
      makeDefault: false,
      signal,
    },
    catalog,
  );
  await bestEffort(
    "signal refreshed CLI models",
    deps.events?.publishSpaceChange?.(accountPreferencesChangesScope(actor.userId), "preferences"),
  );
  // Recompute on every refresh so an unresolved assignment remains visible on a second visit.
  const where = {
    userId: actor.userId,
    space: { memberships: { some: { userId: actor.userId } } },
    modelProvider: provider,
    modelId: { notIn: ids },
  };
  const roleWhere = {
    userId: actor.userId,
    provider,
    modelId: { notIn: ids },
    creditOfferingId: null,
    OR: [{ credentialId }, { credentialId: null }],
  };
  const roleSelect = { role: true, position: true, modelId: true, credentialId: true } as const;
  const [bots, routines, accountRoles, spaceRoles] = await runAsSystem(
    "list member's affected model assignments",
    () =>
      Promise.all([
        deps.prisma.bot.findMany({
          where: {
            ...where,
            archivedAt: null,
            OR: [{ modelCredentialId: credentialId }, { modelCredentialId: null }],
          },
          select: { name: true, modelId: true, modelCredentialId: true },
        }),
        deps.prisma.routine.findMany({
          where: { ...where, bot: { archivedAt: null } },
          select: { name: true, modelId: true },
        }),
        deps.prisma.userModelRoleChoice.findMany({ where: roleWhere, select: roleSelect }),
        deps.prisma.spaceModelRoleChoice.findMany({
          where: {
            ...roleWhere,
            spaceMember: { settingOverrides: { some: { setting: "models" } } },
          },
          select: { ...roleSelect, spaceMember: { select: { space: { select: { name: true } } } } },
        }),
      ]),
  );
  const names = new Set<string>();
  const selected = new Map<string, boolean>();
  async function usesConnection(modelId: string | null, bound?: string | null) {
    if (bound) return bound === credentialId;
    if (!modelId) return false;
    if (!selected.has(modelId)) {
      const choice = await findConnectedModelCredential(
        deps.prisma,
        deps.secrets,
        actor,
        provider,
        modelId,
      );
      selected.set(modelId, choice?.id === credentialId);
    }
    return selected.get(modelId);
  }
  for (const bot of bots)
    if (await usesConnection(bot.modelId, bot.modelCredentialId)) names.add(bot.name);
  for (const routine of routines)
    if (await usesConnection(routine.modelId)) names.add(routine.name);
  for (const choice of [...spaceRoles, ...accountRoles]) {
    if (!(await usesConnection(choice.modelId, choice.credentialId))) continue;
    const scope =
      "spaceMember" in choice
        ? (choice as (typeof spaceRoles)[number]).spaceMember.space.name
        : "Account";
    const purpose =
      choice.role === "approval"
        ? "approval model"
        : choice.role === "computer"
          ? "computer model"
          : "main model";
    names.add(`${scope} · ${purpose}${choice.position ? ` (backup ${choice.position})` : ""}`);
  }
  return { affectedNames: [...names].sort() };
}
