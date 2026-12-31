export type OptimisticUnreadKey = `bot:${string}` | `group:${string}`;

let nextToken = 0;
const optimisticReads = new Map<OptimisticUnreadKey, number>();

/**
 * Marks a chat as optimistically read until its in-flight markRead RPC settles or is cancelled.
 * While active, stale roster refreshes (spaces.list) will not flicker the unread dot back on.
 */
export function beginOptimisticRead(key: OptimisticUnreadKey): number {
  const token = ++nextToken;
  optimisticReads.set(key, token);
  return token;
}

/** Releases an optimistic read hold if it is still the latest one for this chat. Returns true if released. */
export function settleOptimisticRead(key: OptimisticUnreadKey, token: number): boolean {
  if (optimisticReads.get(key) !== token) return false;
  optimisticReads.delete(key);
  return true;
}

/** Clears any active optimistic read for a chat (for instance when the user manually marks unread). */
export function clearOptimisticRead(key: OptimisticUnreadKey): void {
  optimisticReads.delete(key);
}

/** Whether a chat is currently held read optimistically while its markRead RPC is in flight. */
export function isOptimisticallyRead(key: OptimisticUnreadKey): boolean {
  return optimisticReads.has(key);
}

/**
 * Applies active optimistic read holds over an incoming roster list so a spaces.list response
 * captured before markRead landed on the server never flickers the blue unread dot back on.
 */
export function applyOptimisticUnread<T extends { id: string; unread?: boolean }>(
  kind: "bot" | "group",
  rows: T[],
): T[] {
  if (optimisticReads.size === 0) return rows;
  let changed = false;
  const next = rows.map((row) => {
    if (!row.unread || !optimisticReads.has(`${kind}:${row.id}`)) return row;
    changed = true;
    return { ...row, unread: false };
  });
  return changed ? next : rows;
}

/** Clears all optimistic unread holds on sign-out or user switch. */
export function resetOptimisticUnread(): void {
  optimisticReads.clear();
}
