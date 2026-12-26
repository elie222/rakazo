import {
  listPiCatalog,
  listVoiceCatalog,
  modelProviderAllowed,
  modelProviderAllowlist,
  OPENAI_COMPATIBLE_VOICE_PROVIDER_ID,
  openAiCompatibleVoiceServer,
  parseModelConnectionVoiceSecret,
  voiceCatalogEntry,
  voiceModelProvider,
} from "@rakazo/adapters";
import type { Actor, VoiceCatalogEntry } from "@rakazo/contracts";
import { connectionDisplayName } from "@rakazo/contracts";
import {
  newestModelCredentialOrder,
  organizationPolicyForSpace,
  personalModelIn,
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
  const usable = (modelProvider: string) =>
    allowPersonalModels && modelProviderAllowed(allowlist, modelProvider);
  // Without its Models connection such a provider has nothing to connect with.
  const offered = catalog.filter(({ modelProvider }) => !modelProvider || usable(modelProvider));
  const saved = await savedCallModels(deps, actor);
  return Promise.all(
    offered.map(async ({ modelConnection, ...listed }) => {
      // Connecting with the subscription replaced these models, so only who has one still sees it.
      const realtimeModels = listed.realtimeModels?.filter(
        ({ id, modelProvider }) => !modelProvider || (usable(modelProvider) && saved.has(id)),
      );
      const entry = { ...listed, ...(realtimeModels ? { realtimeModels } : {}) };
      // A model provider the deployment refuses can't lend voice a connection or a sign-in.
      const modelProvider = voiceModelProvider(entry.id);
      if (!modelConnection || !usable(modelProvider)) return entry;
      const rows = await deps.prisma.userModelCredential.findMany({
        where: personalModelIn(actor, modelProvider),
        orderBy: newestModelCredentialOrder,
        select: { id: true, provider: true, label: true },
      });
      const models = listPiCatalog().filter((model) => model.provider === modelProvider);
      if (rows.length) {
        // Named as Models names them, so a connection reads the same in both places.
        const providerName = models[0]?.providerName ?? entry.name;
        const modelConnections = rows.map((row) => ({
          id: row.id,
          label: connectionDisplayName(row, providerName),
        }));
        return { ...entry, modelConnection, modelConnections };
      }
      const modelSignIn = models.find((model) => model.signIn)?.oauthLabel;
      return modelSignIn ? { ...entry, modelSignIn } : entry;
    }),
  );
}

/** The call models the account and this Space have chosen. */
async function savedCallModels(deps: VoiceDeps, actor: Pick<Actor, "userId" | "spaceId">) {
  const chosen = { userId: actor.userId, realtimeModel: { not: null } };
  const select = { realtimeModel: true };
  const rows = await Promise.all([
    deps.prisma.userVoicePreference.findMany({ where: chosen, select }),
    deps.prisma.spaceVoicePreference.findMany({
      where: { ...chosen, spaceId: actor.spaceId },
      select,
    }),
  ]);
  return new Set(rows.flat().map(({ realtimeModel }) => realtimeModel));
}

/** Read only the secrets that contribute settings to the credential list. */
export async function voiceCredentialDetails(
  deps: VoiceDeps,
  actor: Pick<Actor, "userId">,
  rows: { provider: string; secretId: string }[],
) {
  const kinds = rows.map(({ provider }) => {
    if (provider === OPENAI_COMPATIBLE_VOICE_PROVIDER_ID) return "server";
    if (voiceCatalogEntry(provider)?.modelConnection) return "link";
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
          : voiceLinkOf(plaintext);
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

export function voiceLinkOf(plaintext: string): { hasKey: boolean; modelCredentialId?: string } {
  const link = parseModelConnectionVoiceSecret(plaintext);
  return link ? { hasKey: false, modelCredentialId: link.credentialId } : { hasKey: true };
}
