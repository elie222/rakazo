import type { SecretStore } from "@rakazo/adapter-kit";
import type { Actor, ModelCredential } from "@rakazo/contracts";
import { canonicalPiProviderId, ThinkingLevelSchema } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { comparePreferenceOrder, newestModelCredentialOrder, personalModelIn } from "@rakazo/db";
import type { CodexLiveCatalog } from "../runtime/pi/models/pi-codex-catalog.js";
import { codexLiveSupportsOptionalDaybreak } from "../runtime/pi/models/pi-codex-catalog.js";
import { CHATGPT_OAUTH_PROVIDER } from "../runtime/pi/models/pi-oauth.js";
import { modelCredentialDto } from "./model-connect.js";
import { loadModelDetails } from "./model-display.js";
import { modelProviderAllowed, modelProviderAllowlist } from "./model-provider-allowlist.js";
import { resolveMemberMainModel } from "./model-roles.js";
import { revokedCliSecretId } from "./model-secret.js";

type ListDeps = {
  prisma: PrismaClient;
  secretStore: Pick<SecretStore, "load">;
  codexCatalog?: CodexLiveCatalog;
};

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
        select: { id: true, ciphertext: true, modelDisplay: true, createdAt: true },
      })
    : [];
  const secretCreatedAt = new Map(secrets.map((row) => [row.id, row.createdAt]));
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
  return { rows, details, secretCreatedAt };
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
  const [main, { rows, details, secretCreatedAt }] = await Promise.all([
    showMainModel ? resolveMemberMainModel(deps, actor, undefined, displayDetails) : null,
    connections,
  ]);
  const preferenceRanks = new Map(
    rows
      .flatMap((row) => row.userPreferences)
      .sort(comparePreferenceOrder)
      .map((preference, index) => [preference.credentialId, index]),
  );
  const daybreakControls = deps.codexCatalog
    ? new Set(
        (
          await Promise.all(
            rows.map(async (row) => {
              if (canonicalPiProviderId(row.provider) !== CHATGPT_OAUTH_PROVIDER) return null;
              const source = details.get(row.secretId);
              if (source?.kind !== "oauth" || source.reconnectRequired) return null;
              return (await codexLiveSupportsOptionalDaybreak(
                deps.codexCatalog,
                actor.userId,
                source,
              ))
                ? row.id
                : null;
            }),
          )
        ).filter((id): id is string => id !== null),
      )
    : undefined;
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
    // Keep the connection's implicit model in the list before deriving names and capabilities.
    const display =
      runsMain &&
      own.defaultModel &&
      (source?.kind === "openai_compatible" || (source?.kind === "cli" && !source.profileId)) &&
      source.enabledModelIds &&
      !source.enabledModelIds.includes(own.defaultModel)
        ? { ...source, enabledModelIds: [...source.enabledModelIds, own.defaultModel] }
        : source;
    const shown = runsMain
      ? {
          ...row,
          isDefault: true,
          defaultModel: main.modelId,
          thinkingLevel: main.thinkingLevel ?? null,
        }
      : own;
    const credential = modelCredentialDto(
      { ...shown, secretCreatedAt: secretCreatedAt.get(row.secretId) },
      display,
    );
    return {
      ...credential,
      ...(row.secretId === revokedCliSecretId(row.id) ? { reconnectRequired: true } : {}),
      ...(daybreakControls?.has(row.id) ? { daybreakControl: true as const } : {}),
      ...(runsMain && own.defaultModel !== shown.defaultModel
        ? { preferenceModelId: own.defaultModel }
        : {}),
      ...(runsMain && source?.kind === "openai_compatible"
        ? { preferenceThinkingLevel: ThinkingLevelSchema.safeParse(own.thinkingLevel).data ?? null }
        : {}),
      ...(runsMain &&
      shown.defaultModel &&
      display?.kind === "openai_compatible" &&
      display.enabledModelIds &&
      !display.enabledModelIds.includes(shown.defaultModel)
        ? {
            displayOnlyModelId: shown.defaultModel,
            enabledModelIds: credential.enabledModelIds?.filter((id) => id !== shown.defaultModel),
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
