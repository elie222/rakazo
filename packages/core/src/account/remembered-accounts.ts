export type RememberedAccount = {
  serverOrigin: string;
  userId: string;
  email: string;
  name?: string;
  lastUsedAt: number;
};

function accountKey(account: Pick<RememberedAccount, "serverOrigin" | "userId">): string {
  return `${account.serverOrigin.trim().toLowerCase()}::${account.userId.trim()}`;
}

/**
 * Add or update a remembered login entry (metadata only — never passwords or tokens),
 * ordered most-recently-used first.
 */
export function upsertRememberedAccount(
  accounts: readonly RememberedAccount[],
  next: RememberedAccount,
): RememberedAccount[] {
  const normalized: RememberedAccount = {
    serverOrigin: next.serverOrigin.trim().toLowerCase(),
    userId: next.userId.trim(),
    email: next.email.trim(),
    ...(next.name?.trim() ? { name: next.name.trim() } : {}),
    lastUsedAt: next.lastUsedAt,
  };
  const key = accountKey(normalized);
  const rest = accounts.filter((entry) => accountKey(entry) !== key);
  return [normalized, ...rest].sort((a, b) => b.lastUsedAt - a.lastUsedAt);
}

/**
 * Remove a single signed-out account without disturbing other remembered logins.
 */
export function removeRememberedAccount(
  accounts: readonly RememberedAccount[],
  target: Pick<RememberedAccount, "serverOrigin" | "userId">,
): RememberedAccount[] {
  const key = accountKey(target);
  return accounts.filter((entry) => accountKey(entry) !== key);
}

/**
 * Resolve a switch target strictly within the same server origin and user id.
 */
export function resolveAccountSwitchTarget(
  accounts: readonly RememberedAccount[],
  target: Pick<RememberedAccount, "serverOrigin" | "userId">,
): RememberedAccount | null {
  const key = accountKey(target);
  return accounts.find((entry) => accountKey(entry) === key) ?? null;
}
