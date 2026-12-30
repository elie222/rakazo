export interface VaultCredentialShareRule {
  id: string;
  name: string;
  ownerUserId: string;
  spaceId: string;
  /** Off by default; only explicitly shared items are visible to other Space members. */
  shared: boolean;
  /** Bots permitted to use this shared credential. Empty list grants access to no bot. */
  allowedBotIds: readonly string[];
  /** Guests are excluded unless explicitly opted in. */
  allowGuests?: boolean;
  /** When provided and non-empty, only these member user IDs may use the shared credential. */
  allowedMemberIds?: readonly string[];
  /** Optional HTTP method allowlist (e.g. ["GET"]) enforced server-side. */
  allowedMethods?: readonly string[];
}

export interface ResolveVaultCredentialInput {
  name: string;
  spaceId: string;
  botId: string;
  callerUserId: string;
  callerIsGuest: boolean;
  method?: string;
  credentials: readonly VaultCredentialShareRule[];
}

export type ResolvedVaultCredential =
  | {
      source: "personal";
      credential: VaultCredentialShareRule;
      ownerUserId: string;
      actingUserId: string;
    }
  | {
      source: "shared";
      credential: VaultCredentialShareRule;
      ownerUserId: string;
      actingUserId: string;
    };

function methodAllowed(rule: VaultCredentialShareRule, method: string | undefined): boolean {
  if (!rule.allowedMethods || rule.allowedMethods.length === 0) return true;
  if (!method) return false;
  const normalized = method.trim().toUpperCase();
  return rule.allowedMethods.some((entry) => entry.trim().toUpperCase() === normalized);
}

/**
 * Resolve a vault credential for a run following #8515:
 * 1. The caller's own personal credential with the same name always wins.
 * 2. Otherwise fall back to an explicitly shared credential in the same Space
 *    that allows the current bot, caller role/membership, and HTTP method.
 */
export function resolveVaultCredential(
  input: ResolveVaultCredentialInput,
): ResolvedVaultCredential | null {
  const personal = input.credentials.find(
    (item) => item.name === input.name && item.ownerUserId === input.callerUserId,
  );
  if (personal) {
    return {
      source: "personal",
      credential: personal,
      ownerUserId: personal.ownerUserId,
      actingUserId: input.callerUserId,
    };
  }

  for (const item of input.credentials) {
    if (item.name !== input.name) continue;
    if (!item.shared) continue;
    if (item.spaceId !== input.spaceId) continue;
    if (!item.allowedBotIds.includes(input.botId)) continue;
    if (input.callerIsGuest && !item.allowGuests) continue;
    if (
      item.allowedMemberIds &&
      item.allowedMemberIds.length > 0 &&
      !item.allowedMemberIds.includes(input.callerUserId)
    ) {
      continue;
    }
    if (!methodAllowed(item, input.method)) continue;

    return {
      source: "shared",
      credential: item,
      ownerUserId: item.ownerUserId,
      actingUserId: input.callerUserId,
    };
  }

  return null;
}

/**
 * Build redacted metadata for `list_secrets` without ever exposing credential values.
 */
export function summarizeSharedCredentialForMember(
  resolved: ResolvedVaultCredential,
  ownerDisplayName: string,
): {
  id: string;
  name: string;
  shared: boolean;
  ownerDisplayName?: string;
} {
  if (resolved.source === "personal") {
    return {
      id: resolved.credential.id,
      name: resolved.credential.name,
      shared: false,
    };
  }
  return {
    id: resolved.credential.id,
    name: resolved.credential.name,
    shared: true,
    ownerDisplayName,
  };
}
