import { createListeners } from "@rakazo/core";

let cachedUserId: string | null | undefined;
const listeners = createListeners<string | null>();

/** Current signed-in user id tracked by the query cache, or `undefined` before auth settles. */
export function getQueryUserId(): string | null | undefined {
  return cachedUserId;
}

/** Subscribes to sign-in, sign-out, and user-switch transitions without importing `query.ts`. */
export function onQueryUserChange(listener: (userId: string | null) => void): () => void {
  return listeners.subscribe(listener);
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
  listeners.emit(userId);
  return listeners.size;
}
