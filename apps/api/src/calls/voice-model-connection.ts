import {
  listPiCatalog,
  listVoiceCatalog,
  modelProviderAllowed,
  modelProviderAllowlist,
  OPENAI_COMPATIBLE_VOICE_PROVIDER_ID,
  openAiCompatibleVoiceServer,
  parseModelConnectionVoiceSecret,
  voiceCallModelProviders,
  voiceCallModelSecret,
  voiceCatalogEntry,
} from "@rakazo/adapters";
import type { Actor, VoiceCatalogEntry } from "@rakazo/contracts";
import { connectionDisplayName, storedPiProviderIds } from "@rakazo/contracts";
import type { Prisma } from "@rakazo/db";
import {
  findModelCredential,
  newestModelCredentialOrder,
  organizationPolicyForSpace,
  personalModelIn,
  runAsSystemInTransaction,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { VoiceDeps } from "./voice.js";

/**
 * The catalog as this account sees it. A provider that can use a model connection lists the
 * account's connections to it, or offers its Models sign-in when there are none.
 */
export async function accountVoiceCatalog(
  deps: VoiceDeps,
  actor: Pick<Actor, "userId" | "spaceId">,
): Promise<VoiceCatalogEntry[]> {
  const catalog = listVoiceCatalog({ allowPrivateEndpoint: deps.env?.mcpAllowPrivateEndpoint });
  const allowlist = modelProviderAllowlist();
  const { allowPersonalModels } = await organizationPolicyForSpace(deps.prisma, actor.spaceId);
  const piCatalog = listPiCatalog();
  return Promise.all(
    catalog.map(async ({ modelConnection, ...listed }) => {
      const realtimeModels = listed.realtimeModels?.filter(
        ({ modelProvider }) =>
          !modelProvider || (allowPersonalModels && modelProviderAllowed(allowlist, modelProvider)),
      );
      const entry = { ...listed, ...(realtimeModels ? { realtimeModels } : {}) };
      // A model provider the deployment refuses can't lend voice a connection or a sign-in.
      const sameProviderAllowed =
        allowPersonalModels &&
        Boolean(modelConnection) &&
        modelProviderAllowed(allowlist, entry.id);
      const callModelProviders = [
        ...new Set(
          (realtimeModels ?? []).flatMap(({ modelProvider }) =>
            modelProvider ? [modelProvider] : [],
          ),
        ),
      ];
      const providers = [
        ...(sameProviderAllowed ? [entry.id] : []),
        ...callModelProviders.filter((id) => !sameProviderAllowed || id !== entry.id),
      ];
      if (!providers.length) return entry;
      const storedProviders = [...new Set(providers.flatMap(storedPiProviderIds))];
      const rows = await deps.prisma.userModelCredential.findMany({
        where: {
          ...personalModelIn(actor),
          provider: storedProviders.length === 1 ? storedProviders[0] : { in: storedProviders },
        },
        orderBy: newestModelCredentialOrder,
        select: { id: true, provider: true, label: true },
      });
      if (rows.length) {
        // Named as Models names them, so a connection reads the same in both places.
        const modelConnections = rows.map((row) => {
          const providerName =
            piCatalog.find((model) => model.provider === row.provider)?.providerName ??
            (row.provider === entry.id ? entry.name : row.provider);
          return {
            id: row.id,
            label: connectionDisplayName(row, providerName),
          };
        });
        return { ...entry, modelConnection: true, modelConnections };
      }
      for (const providerId of providers) {
        const modelSignIn = piCatalog.find(
          (model) => model.provider === providerId && model.signIn,
        )?.oauthLabel;
        if (modelSignIn) {
          return providerId === entry.id
            ? { ...entry, modelSignIn }
            : { ...entry, modelSignIn, modelSignInProvider: providerId };
        }
      }
      return entry;
    }),
  );
}

/** Read only the secrets that contribute settings to the credential list. */
export async function voiceCredentialDetails(
  deps: VoiceDeps,
  actor: Pick<Actor, "userId">,
  rows: { provider: string; secretId: string }[],
) {
  const kinds = rows.map(({ provider }) => {
    if (provider === OPENAI_COMPATIBLE_VOICE_PROVIDER_ID) return "server";
    if (voiceCatalogEntry(provider)?.modelConnection || voiceCallModelProviders(provider).length)
      return "link";
    return null;
  });
  const ids = rows.flatMap((row, index) => (kinds[index] ? [row.secretId] : []));
  const secrets = ids.length
    ? await deps.prisma.secret
        .findMany({
          where: { id: { in: ids }, userId: actor.userId, spaceId: null },
          select: { id: true, ciphertext: true },
        })
        .catch((error: unknown) => {
          // Link status requires a successful read. Server settings alone are best effort.
          if (kinds.includes("link")) throw error;
          return [];
        })
    : [];
  const byId = new Map(secrets.map((secret) => [secret.id, secret]));
  return Promise.all(
    rows.map(async (row, index) => {
      const kind = kinds[index];
      const secret = byId.get(row.secretId);
      if (!secret || !kind) return { hasKey: true };
      try {
        const plaintext = await deps.secrets.load(secret.ciphertext, secret.id);
        return kind === "server"
          ? { hasKey: true, server: openAiCompatibleVoiceServer(plaintext) }
          : voiceLinkOf(row.provider, plaintext);
      } catch (error) {
        if (kind === "link")
          getLogger().warn("could not read voice credential link", {
            provider: row.provider,
            reason: error instanceof Error ? error.name : "unknown",
          });
        return { hasKey: true };
      }
    }),
  );
}

export function voiceLinkOf(
  provider: string,
  plaintext: string,
): { hasKey: boolean; modelCredentialId?: string; realtimeOnly?: boolean } {
  const link = parseModelConnectionVoiceSecret(plaintext);
  if (!link) return { hasKey: true };
  const realtimeOnly = Boolean(voiceCallModelSecret(provider, plaintext));
  return {
    hasKey: false,
    modelCredentialId: link.credentialId,
    ...(realtimeOnly ? { realtimeOnly: true } : {}),
  };
}

/** Resolves which model provider backs a keyless voice connection for this account. */
export async function linkedVoiceModelProvider(
  deps: VoiceDeps,
  actor: Pick<Actor, "userId" | "spaceId">,
  provider: string,
  modelCredentialId?: string,
): Promise<string | undefined> {
  const entry = voiceCatalogEntry(provider);
  const callModelProviders = voiceCallModelProviders(provider);
  const candidates = [
    ...(entry?.modelConnection ? [provider] : []),
    ...callModelProviders.filter((id) => !entry?.modelConnection || id !== provider),
  ];
  if (!candidates.length) return undefined;
  if (candidates.length === 1) return candidates[0];
  if (modelCredentialId) {
    const storedProviders = [...new Set(candidates.flatMap(storedPiProviderIds))];
    const row = await deps.prisma.userModelCredential.findFirst({
      where: {
        ...personalModelIn(actor),
        id: modelCredentialId,
        provider: storedProviders.length === 1 ? storedProviders[0] : { in: storedProviders },
      },
      select: { provider: true },
    });
    return row?.provider;
  }
  for (const candidate of candidates) {
    if (await findModelCredential(deps.prisma, actor, candidate)) return candidate;
  }
  return candidates[0];
}

/**
 * A self-hosted connection's editable settings, read from its secret. Undefined for
 * hosted providers and for a secret that cannot be read, which still lists the connection.
 */
export async function voiceCredentialServer(
  deps: VoiceDeps,
  actor: Actor,
  row: { provider: string; secretId: string },
) {
  if (row.provider !== OPENAI_COMPATIBLE_VOICE_PROVIDER_ID) return undefined;
  try {
    const secret = await deps.prisma.secret.findFirst({
      where: { id: row.secretId, userId: actor.userId, spaceId: null },
    });
    if (!secret) return undefined;
    return openAiCompatibleVoiceServer(await deps.secrets.load(secret.ciphertext, secret.id));
  } catch {
    // Reconnecting replaces an unreadable secret.
    return undefined;
  }
}

/**
 * Keeps every settings copy of a replaced voice credential on its linked call model so
 * customized Spaces do not send a call-model link's token to an API-key-only endpoint.
 */
export async function syncLinkedCallModelPreferences(
  tx: Prisma.TransactionClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  scope: "account" | "space",
  credentialId: string,
  callModel: string,
) {
  const where = { userId: actor.userId, credentialId };
  if (scope === "space") {
    await tx.userVoicePreference.updateMany({ where, data: { realtimeModel: callModel } });
  }
  await runAsSystemInTransaction(
    tx,
    "move a voice connection's other Spaces onto its linked call model",
    () =>
      tx.spaceVoicePreference.updateMany({
        where: {
          ...where,
          spaceMember: { settingOverrides: { some: { setting: "voice" } } },
          ...(scope === "space" ? { spaceId: { not: actor.spaceId } } : {}),
        },
        data: { realtimeModel: callModel },
      }),
  );
}
