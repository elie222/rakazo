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
      plaintext: serializeModelSecret({ ...secret, enabledModelIds: ids }),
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
  const [bots, routines] = await runAsSystem("list member's affected model assignments", () =>
    Promise.all([
      deps.prisma.bot.findMany({
        where: {
          ...where,
          archivedAt: null,
          OR: [{ modelCredentialId: credentialId }, { modelCredentialId: null }],
        },
        select: { name: true, modelId: true, modelCredentialId: true, spaceId: true },
      }),
      deps.prisma.routine.findMany({
        where: { ...where, bot: { archivedAt: null } },
        select: { name: true, modelId: true, spaceId: true },
      }),
    ]),
  );
  const names = new Set<string>();
  for (const pin of [...bots, ...routines]) {
    if (!pin.modelId) continue;
    const bound = "modelCredentialId" in pin ? pin.modelCredentialId : null;
    if (
      bound === credentialId ||
      (!bound &&
        (
          await findConnectedModelCredential(
            deps.prisma,
            deps.secrets,
            { ...actor, spaceId: pin.spaceId },
            provider,
            pin.modelId,
          )
        )?.id === credentialId)
    )
      names.add(pin.name);
  }
  return { affectedNames: [...names].sort() };
}
