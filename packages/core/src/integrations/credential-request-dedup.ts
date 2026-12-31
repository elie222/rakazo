export type ExistingOriginAccess = {
  kind: "saved_login" | "connected_app";
  origin: string;
};

function normalizeOrigin(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).origin.toLowerCase();
  } catch {
    return trimmed.toLowerCase().replace(/\/+$/, "");
  }
}

/**
 * Check whether an origin already has a saved vault login or connected app
 * before raising a new credential or takeover card.
 */
export function findExistingOriginAccess(input: {
  origin: string;
  savedLoginOrigins?: readonly string[];
  connectedAppOrigins?: readonly string[];
}): ExistingOriginAccess | null {
  const target = normalizeOrigin(input.origin);
  if (!target) return null;
  if (input.savedLoginOrigins?.some((entry) => normalizeOrigin(entry) === target)) {
    return { kind: "saved_login", origin: target };
  }
  if (input.connectedAppOrigins?.some((entry) => normalizeOrigin(entry) === target)) {
    return { kind: "connected_app", origin: target };
  }
  return null;
}

/**
 * Build a stable deduplication key for a pending credential request scoped by service and account.
 */
export function pendingCredentialRequestKey(input: {
  service: string;
  account?: string | null;
}): string {
  const service = normalizeOrigin(input.service) ?? input.service.trim().toLowerCase();
  const account = input.account?.trim().toLowerCase() ?? "";
  return account ? `${service}::${account}` : service;
}

/**
 * Return `false` when a pending credential request already exists for the same service and account.
 */
export function shouldCreatePendingCredentialRequest(input: {
  pendingKeys: ReadonlySet<string> | readonly string[];
  service: string;
  account?: string | null;
}): boolean {
  const key = pendingCredentialRequestKey(input);
  if (!key) return false;
  const pending = input.pendingKeys instanceof Set ? input.pendingKeys : new Set(input.pendingKeys);
  return !pending.has(key);
}
