let cachedUserId: string | null | undefined;
const listeners = new Set<(userId: string | null) => void>();

/** Current signed-in user id tracked by the query cache, or `undefined` before auth settles. */
export function getQueryUserId(): string | null | undefined {
  return cachedUserId;
}

/** Subscribes to sign-in, sign-out, and user-switch transitions without importing `query.ts`. */
export function onQueryUserChange(listener: (userId: string | null) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Records the active user id and notifies subscribers (returns subscriber count). */
export function notifyQueryUserChange(userId: string | null): number {
  cachedUserId = userId;
  if (!userId && typeof window !== "undefined") {
    try {
      window.localStorage.removeItem("rakazo:billing-open-user");
    } catch {
      // Ignore storage failures in private mode.
    }
  }
  for (const listener of listeners) listener(userId);
  return listeners.size;
}
