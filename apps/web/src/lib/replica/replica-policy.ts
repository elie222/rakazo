export const REPLICA_MAX_THREADS = 20;
export const REPLICA_MAX_MESSAGES_PER_THREAD = 200;
export const REPLICA_MAX_CURSOR_GAP = 500;

export type ReplicaScope = {
  userId: string;
  spaceId: string;
  threadId?: string;
};

export function replicaKey(scope: ReplicaScope): string {
  return scope.threadId
    ? `${scope.userId}:${scope.spaceId}:${scope.threadId}`
    : `${scope.userId}:${scope.spaceId}`;
}

/**
 * Guard against late responses from a previous account or Space landing under the wrong key.
 */
export function shouldAcceptReplicaWrite(input: {
  requestUserId: string;
  requestSpaceId: string;
  activeUserId: string | null | undefined;
  activeSpaceId: string | null | undefined;
}): boolean {
  return (
    Boolean(input.activeUserId) &&
    Boolean(input.activeSpaceId) &&
    input.requestUserId === input.activeUserId &&
    input.requestSpaceId === input.activeSpaceId
  );
}

/**
 * Decide whether the client must refetch and replace a cached thread replica
 * instead of resuming from its stored event cursor.
 */
export function shouldRefetchFromCursor(input: {
  replicaThreadId: string;
  serverThreadId: string;
  replicaCursor: number;
  serverCursor: number;
  maxGap?: number;
}): boolean {
  if (input.replicaThreadId !== input.serverThreadId) return true;
  if (input.serverCursor < input.replicaCursor) return true;
  const maxGap = input.maxGap ?? REPLICA_MAX_CURSOR_GAP;
  return input.serverCursor - input.replicaCursor > maxGap;
}

/**
 * Keep only the most recently used thread replicas within `maxThreads`.
 */
export function pruneReplicaThreads<T extends { threadId: string; updatedAt: number }>(
  entries: readonly T[],
  maxThreads = REPLICA_MAX_THREADS,
): T[] {
  if (maxThreads <= 0) return [];
  return [...entries].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, maxThreads);
}

/**
 * Keep only the trailing `maxMessages` entries for a thread replica.
 */
export function boundReplicaMessages<T>(
  messages: readonly T[],
  maxMessages = REPLICA_MAX_MESSAGES_PER_THREAD,
): T[] {
  if (maxMessages <= 0) return [];
  return messages.length > maxMessages ? messages.slice(-maxMessages) : [...messages];
}
