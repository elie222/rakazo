import { hash } from "node:crypto";
import {
  listPiCatalog,
  listVoiceCatalog,
  modelProviderAllowed,
  modelProviderAllowlist,
  OPENAI_COMPATIBLE_VOICE_PROVIDER_ID,
  openAiCompatibleVoiceServer,
  parseModelConnectionVoiceSecret,
  voiceCatalogEntry,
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
  const entries = await Promise.all(
    catalog.map(async ({ modelConnection, ...listed }) => {
      const realtimeModels = listed.realtimeModels?.filter(
        ({ modelProvider }) =>
          !modelProvider || (allowPersonalModels && modelProviderAllowed(allowlist, modelProvider)),
      );
      const entry = { ...listed, ...(realtimeModels ? { realtimeModels } : {}) };
      // A model provider the deployment refuses can't lend voice a connection or a sign-in.
      if (!allowPersonalModels || !modelConnection || !modelProviderAllowed(allowlist, entry.id)) {
        return entry.modelConnectionOnly ? null : entry;
      }
      const rows = await deps.prisma.userModelCredential.findMany({
        where: personalModelIn(actor, entry.id),
        orderBy: newestModelCredentialOrder,
        select: { id: true, provider: true, label: true },
      });
      const models = listPiCatalog().filter((model) => model.provider === entry.id);
      if (rows.length) {
        // Named as Models names them, so a connection reads the same in both places.
        const providerName = models[0]?.providerName ?? entry.name;
        const modelConnections = rows.map((row) => ({
          id: row.id,
          label: connectionDisplayName(row, providerName),
        }));
        if (entry.serverEndpoint) return { ...entry, speechConnections: modelConnections };
        return { ...entry, modelConnection, modelConnections };
      }
      const modelSignIn = models.find((model) => model.signIn)?.oauthLabel;
      return modelSignIn ? { ...entry, modelSignIn } : entry;
    }),
  );
  return entries.filter((entry): entry is VoiceCatalogEntry => entry !== null);
}

// Reconnecting replaces the secret, even on older servers that preserve the call preference.
export function callModelPrefix(secretId: string) {
  return `live@${hash("sha256", secretId, "base64url")}:`;
}

export function savedCallModel(row: {
  provider: string;
  secretId?: string;
  realtimeModel?: string | null;
}) {
  if (!voiceCatalogEntry(row.provider)?.optionalRealtime) return row.realtimeModel;
  const prefix = row.secretId && callModelPrefix(row.secretId);
  return prefix && row.realtimeModel?.startsWith(prefix)
    ? row.realtimeModel.slice(prefix.length)
    : undefined;
}

export async function readVoiceSecret(
  deps: VoiceDeps,
  actor: Pick<Actor, "userId">,
  secretId: string,
) {
  const secret = await deps.prisma.secret.findFirst({
    where: { id: secretId, userId: actor.userId, spaceId: null },
  });
  return secret ? deps.secrets.load(secret.ciphertext, secret.id) : null;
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
    const plaintext = await readVoiceSecret(deps, actor, row.secretId);
    return plaintext ? openAiCompatibleVoiceServer(plaintext) : undefined;
  } catch {
    // Reconnecting replaces an unreadable secret.
    return undefined;
  }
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
