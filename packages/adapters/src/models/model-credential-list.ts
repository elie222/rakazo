import type { SecretStore } from "@rakazo/adapter-kit";
import type { Actor, ModelCredential } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { comparePreferenceOrder, newestModelCredentialOrder, personalModelIn } from "@rakazo/db";
import { modelCredentialDto } from "./model-connect.js";
import { loadModelDetails } from "./model-display.js";
import { modelProviderAllowed, modelProviderAllowlist } from "./model-provider-allowlist.js";
import { resolveMemberMainModel } from "./model-roles.js";
import { revokedCliSecretId } from "./model-secret.js";

type ListDeps = { prisma: PrismaClient; secretStore: Pick<SecretStore, "load"> };

async function loadConnections(
  deps: ListDeps,
  actor: Pick<Actor, "userId" | "spaceId">,
  runnable: boolean,
) {
  const { userId } = actor;
  const allRows = await deps.prisma.userModelCredential.findMany({
    where: personalModelIn(actor),
    include: { userPreferences: { where: { userId } } },
    orderBy: newestModelCredentialOrder,
  });
  const allowlist = modelProviderAllowlist();
  const rows = runnable
    ? allRows.filter((row) => modelProviderAllowed(allowlist, row.provider))
    : allRows;
  const secrets = rows.length
    ? await deps.prisma.secret.findMany({
        where: {
          id: { in: rows.map((row) => row.secretId) },
          userId,
          spaceId: null,
        },
        select: { id: true, ciphertext: true, modelDisplay: true },
      })
    : [];
  const details = new Map(
    await Promise.all(
      secrets.map(
        async (row) =>
          [
            row.id,
            await loadModelDetails(
              deps.prisma,
              deps.secretStore,
              userId,
              row,
              runnable ? "selection" : "settings",
            ),
          ] as const,
      ),
    ),
  );
  return { rows, details };
}

/**
 * The member's model connections, newest first, as every model picker reads them. With
 * `showMainModel`, the connection running the member's main model shows that model, as apps
 * display it. With `runnable`, only connections a run could use are listed: an allowed provider
 * whose secret loads. Display reads prefer saved settings and only open the credential when
 * those settings are unavailable.
 */
export async function listModelCredentials(
  deps: ListDeps,
  actor: Pick<Actor, "userId" | "spaceId">,
  { showMainModel = false, runnable = false }: { showMainModel?: boolean; runnable?: boolean } = {},
): Promise<ModelCredential[]> {
  const connections = loadConnections(deps, actor, runnable);
  const displayDetails = async (secretId: string) => (await connections).details.get(secretId);
  const [main, { rows, details }] = await Promise.all([
    showMainModel ? resolveMemberMainModel(deps, actor, undefined, displayDetails) : null,
    connections,
  ]);
  const preferenceRanks = new Map(
    rows
      .flatMap((row) => row.userPreferences)
      .sort(comparePreferenceOrder)
      .map((preference, index) => [preference.credentialId, index]),
  );
  const listed = rows.map(({ userPreferences, ...row }) => {
    const preference = userPreferences[0];
    const own = {
      ...row,
      defaultModel: preference?.modelId ?? null,
      thinkingLevel: preference?.thinkingLevel ?? null,
    };
    const runsMain = main?.credential && main.credential.id === row.id;
    const source = details.get(row.secretId);
    if (!source && runnable) return null;
    const listed = modelCredentialDto(own, source);
    // The connection running the main model shows that model, as apps read it,
    // while its own model stays enabled.
    const shown = runsMain
      ? modelCredentialDto(
          {
            ...row,
            isDefault: true,
            defaultModel: main.modelId,
            thinkingLevel: main.thinkingLevel ?? null,
          },
          source,
        )
      : listed;
    return {
      ...shown,
      ...(row.secretId === revokedCliSecretId(row.id) ? { reconnectRequired: true } : {}),
      ...(shown.enabledModelIds
        ? {
            enabledModelIds: [
              ...new Set([...shown.enabledModelIds, ...(listed.enabledModelIds ?? [])]),
            ],
          }
        : {}),
      ...(preference ? { preferenceRank: preferenceRanks.get(preference.credentialId) } : {}),
    };
  });
  // A connection waiting to be signed in again cannot run anything until it is.
  return listed.filter(
    (credential): credential is NonNullable<typeof credential> =>
      credential !== null && !(runnable && credential.reconnectRequired),
  );
}
