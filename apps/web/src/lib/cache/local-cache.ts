import type { AppBootstrap, Space, ThreadSnapshot } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { QueryClient } from "@tanstack/react-query";
import type { ChatTarget } from "../query/query";
import { spaceQueries, spaceSeedKey } from "../query/query";
import { getQueryUserId, onQueryUserChange } from "../query/query-user";

const DB_NAME = "rakazo-local-cache";
const DB_VERSION = 1;
const STORE_NAME = "entries";
const SCHEMA_VERSION = 1;

/** Keep local thread snapshots small and fast; older history still loads on scroll-up. */
export const MAX_CACHED_MESSAGES = 40;
/** Cap persisted threads per user so IndexedDB stays bounded without complex eviction. */
export const MAX_CACHED_THREADS = 50;

export type CachedRecord =
  | {
      key: string;
      scope: string;
      userScope: string;
      kind: "bootstrap";
      spaceId: string;
      schemaVersion: number;
      savedAt: number;
      data: AppBootstrap;
    }
  | {
      key: string;
      scope: string;
      userScope: string;
      kind: "thread";
      spaceId: string;
      target: ChatTarget;
      schemaVersion: number;
      savedAt: number;
      data: ThreadSnapshot;
    };

export type LocalCacheBackend = {
  getByScope: (scope: string) => Promise<CachedRecord[]>;
  getByUserScope: (userScope: string) => Promise<CachedRecord[]>;
  put: (record: CachedRecord) => Promise<void>;
  deleteKeys: (keys: readonly string[]) => Promise<void>;
  deleteUserScope: (userScope: string) => Promise<void>;
  clearAll: () => Promise<void>;
};

function currentOrigin(): string {
  return typeof window !== "undefined" && window.location?.origin
    ? window.location.origin
    : "local";
}

function userScopeKey(origin: string, userId: string): string {
  return `${origin}\nuser:${userId}`;
}

function spaceScopeKey(origin: string, userId: string, spaceId: string): string {
  return `${userScopeKey(origin, userId)}\nspace:${spaceId}`;
}

function threadRecordKey(scope: string, target: ChatTarget): string {
  return "groupId" in target && target.groupId
    ? `${scope}\nthread:group:${target.groupId}`
    : `${scope}\nthread:bot:${target.botId}`;
}

function bootstrapRecordKey(scope: string): string {
  return `${scope}\nbootstrap`;
}

/**
 * Keeps only the most recent messages for instant first-frame painting and offline reading,
 * preserves olderCursor so scrolling up fetches earlier history seamlessly, and strips
 * protected credential/answer/detail fields from secret ask blocks before persisting to disk.
 */
export function trimThreadSnapshot(snapshot: ThreadSnapshot): ThreadSnapshot {
  const trimmed =
    snapshot.messages.length > MAX_CACHED_MESSAGES
      ? snapshot.messages.slice(-MAX_CACHED_MESSAGES)
      : snapshot.messages;
  const sanitized = trimmed.map((message) => {
    let blocksChanged = false;
    const blocks = message.blocks.map((block) => {
      if (block.kind !== "ask" || block.input !== "secret") return block;
      blocksChanged = true;
      const { credential: _credential, answer: _answer, detail: _detail, ...saved } = block;
      return saved;
    });
    return blocksChanged ? { ...message, blocks } : message;
  });
  const firstKeptSeq =
    snapshot.messages.length > MAX_CACHED_MESSAGES ? sanitized[0]?.seq : undefined;
  return {
    ...snapshot,
    messages: sanitized,
    olderCursor:
      typeof firstKeptSeq === "number"
        ? snapshot.olderCursor === null
          ? firstKeptSeq
          : Math.max(snapshot.olderCursor, firstKeptSeq)
        : snapshot.olderCursor,
  };
}

/** Saves the sidebar as the server sent it, without routines and with its open chat trimmed. */
function sanitizeBootstrapForCache(bootstrap: AppBootstrap): AppBootstrap {
  return {
    ...bootstrap,
    thread: bootstrap.thread ? trimThreadSnapshot(bootstrap.thread) : null,
    routines: [],
  };
}

function openIndexedDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: "key" });
          store.createIndex("scope", "scope", { unique: false });
          store.createIndex("userScope", "userScope", { unique: false });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function idbTransactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

function createIndexedDbBackend(): LocalCacheBackend {
  let dbPromise: Promise<IDBDatabase | null> | null = null;
  const getDb = () => {
    dbPromise ??= openIndexedDb();
    return dbPromise;
  };
  return {
    async getByScope(scope) {
      const db = await getDb();
      if (!db) return [];
      const tx = db.transaction(STORE_NAME, "readonly");
      const index = tx.objectStore(STORE_NAME).index("scope");
      const rows = (await idbRequest(index.getAll(scope))) as CachedRecord[];
      return rows ?? [];
    },
    async getByUserScope(userScope) {
      const db = await getDb();
      if (!db) return [];
      const tx = db.transaction(STORE_NAME, "readonly");
      const index = tx.objectStore(STORE_NAME).index("userScope");
      const rows = (await idbRequest(index.getAll(userScope))) as CachedRecord[];
      return rows ?? [];
    },
    async put(record) {
      const db = await getDb();
      if (!db) return;
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(record);
      await idbTransactionDone(tx);
    },
    async deleteKeys(keys) {
      if (keys.length === 0) return;
      const db = await getDb();
      if (!db) return;
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      for (const key of keys) store.delete(key);
      await idbTransactionDone(tx);
    },
    async deleteUserScope(userScope) {
      const db = await getDb();
      if (!db) return;
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const index = store.index("userScope");
      const keys = (await idbRequest(index.getAllKeys(userScope))) as IDBValidKey[];
      for (const key of keys) store.delete(key);
      await idbTransactionDone(tx);
    },
    async clearAll() {
      const db = await getDb();
      if (!db) return;
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).clear();
      await idbTransactionDone(tx);
    },
  };
}

/**
 * Epoch-fenced local-first cache for web & desktop (modeled in scripts/formal-models/web-thread-cache.tla):
 * - Sign-out or user switch bumps authEpoch synchronously and wipes the leaving user's disk entries.
 * - Slow IndexedDB hydrations never overwrite live data or cross an authEpoch boundary.
 * - In-flight disk writes are dropped if authEpoch changed before commit.
 */
export function createLocalCache(
  backend: LocalCacheBackend,
  options: { origin?: () => string; now?: () => number } = {},
) {
  const origin = options.origin ?? currentOrigin;
  const now = options.now ?? Date.now;
  let authEpoch = 0;
  let activeUserId: string | null = null;
  const liveKeys = new Set<string>();
  const diskHydratedKeys = new Set<string>();
  const hydratedSpaces = new Set<string>();
  let threadSavedAt: Map<string, number> | null = null;
  let threadIndexPromise: Promise<Map<string, number> | null> | null = null;

  function seedThreadIndex(rows: readonly CachedRecord[]): Map<string, number> {
    const index = threadSavedAt ?? new Map<string, number>();
    for (const row of rows) {
      if (row.kind !== "thread") continue;
      const existing = index.get(row.key);
      if (existing === undefined || row.savedAt > existing) index.set(row.key, row.savedAt);
    }
    threadSavedAt = index;
    return index;
  }

  async function ensureThreadIndex(
    epoch: number,
    userId: string,
  ): Promise<Map<string, number> | null> {
    if (!isCurrent(epoch, userId)) return null;
    if (threadSavedAt) return threadSavedAt;
    if (!threadIndexPromise) {
      const loadEpoch = epoch;
      threadIndexPromise = bestEffort(
        "read local cache for eviction",
        backend.getByUserScope(userScopeKey(origin(), userId)),
      )
        .then((rows) => {
          if (!isCurrent(loadEpoch, userId)) return null;
          return seedThreadIndex(rows ?? []);
        })
        .finally(() => {
          if (authEpoch === loadEpoch) threadIndexPromise = null;
        });
    }
    return threadIndexPromise;
  }

  function serializedKey(queryKey: readonly unknown[]): string {
    return JSON.stringify(queryKey);
  }

  function isCurrent(epoch: number, userId: string): boolean {
    return epoch === authEpoch && activeUserId === userId;
  }

  /** Bumps the auth epoch on sign-out or user switch and wipes persisted disk entries. */
  function setUser(userId: string | null): Promise<void> {
    if (userId === null) {
      // Always wipe persisted entries when confirmed signed out, even on a fresh anonymous page
      // after a session was revoked elsewhere while the app was closed.
      activeUserId = null;
      authEpoch += 1;
      liveKeys.clear();
      hydratedSpaces.clear();
      threadSavedAt = null;
      threadIndexPromise = null;
      return bestEffort("clear local cache on sign-out", backend.clearAll()).then(() => undefined);
    }
    if (activeUserId === userId) return Promise.resolve();
    const previousUserId = activeUserId;
    activeUserId = userId;
    authEpoch += 1;
    liveKeys.clear();
    diskHydratedKeys.clear();
    hydratedSpaces.clear();
    threadSavedAt = null;
    threadIndexPromise = null;
    if (previousUserId) {
      return bestEffort(
        "clear departing user local cache",
        backend.deleteUserScope(userScopeKey(origin(), previousUserId)),
      ).then(() => undefined);
    }
    return Promise.resolve();
  }

  function markLive(queryKey: readonly unknown[]): void {
    const keyId = serializedKey(queryKey);
    liveKeys.add(keyId);
    diskHydratedKeys.delete(keyId);
  }

  /** Whether this query key currently holds a disk-hydrated snapshot not yet revalidated live. */
  function isDiskHydrated(queryKey: readonly unknown[]): boolean {
    return diskHydratedKeys.has(serializedKey(queryKey));
  }

  async function pruneUserThreads(
    epoch: number,
    userId: string,
    written?: { key: string; savedAt: number },
  ): Promise<void> {
    if (!isCurrent(epoch, userId)) return;
    let index = threadSavedAt;
    if (!index) {
      index = await ensureThreadIndex(epoch, userId);
      if (!index || !isCurrent(epoch, userId)) return;
    }
    if (written) {
      const existing = index.get(written.key);
      if (existing === undefined || written.savedAt > existing) {
        index.set(written.key, written.savedAt);
      }
    }
    if (index.size <= MAX_CACHED_THREADS) return;
    const staleKeys = [...index.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(MAX_CACHED_THREADS)
      .map(([key]) => key);
    for (const key of staleKeys) index.delete(key);
    if (!isCurrent(epoch, userId)) return;
    await bestEffort("evict old local cache threads", backend.deleteKeys(staleKeys));
  }

  /**
   * Hydrates a space's persisted bootstrap and thread snapshots into queryClient without
   * overwriting live data. When `spaceId` is null (default landing Space), picks the user's
   * most recently cached Space. Returns the hydrated spaceId if any records were loaded.
   */
  async function hydrateSpace(
    client: QueryClient,
    userId: string | null,
    spaceId: string | null,
  ): Promise<string | null> {
    if (!userId) return null;
    const epoch = authEpoch;
    if (!isCurrent(epoch, userId)) return null;
    let resolvedSpaceId = spaceId;
    let rows: CachedRecord[];
    if (resolvedSpaceId) {
      const scope = spaceScopeKey(origin(), userId, resolvedSpaceId);
      if (hydratedSpaces.has(scope)) return null;
      hydratedSpaces.add(scope);
      rows = (await bestEffort("hydrate space local cache", backend.getByScope(scope))) ?? [];
    } else {
      const all =
        (await bestEffort(
          "hydrate default space local cache",
          backend.getByUserScope(userScopeKey(origin(), userId)),
        )) ?? [];
      if (!isCurrent(epoch, userId)) return null;
      seedThreadIndex(all);
      const latestBootstrap = all
        .filter((row) => row.kind === "bootstrap" && row.schemaVersion === SCHEMA_VERSION)
        .sort((a, b) => b.savedAt - a.savedAt)[0];
      if (!latestBootstrap) return null;
      resolvedSpaceId = latestBootstrap.spaceId;
      const scope = spaceScopeKey(origin(), userId, resolvedSpaceId);
      if (hydratedSpaces.has(scope)) return null;
      hydratedSpaces.add(scope);
      rows = all.filter((row) => row.scope === scope);
    }
    if (!isCurrent(epoch, userId)) return null;
    const queries = spaceQueries(userId, resolvedSpaceId);
    let hydratedAny = false;
    for (const row of rows) {
      if (row.schemaVersion !== SCHEMA_VERSION) continue;
      if (row.kind === "bootstrap") {
        const sanitizedBootstrap = sanitizeBootstrapForCache(row.data);
        for (const seedSpaceId of spaceId ? [resolvedSpaceId] : [resolvedSpaceId, null]) {
          const key = spaceSeedKey(userId, seedSpaceId);
          const keyId = serializedKey(key);
          if (liveKeys.has(keyId) || client.getQueryData(key) !== undefined) continue;
          client.setQueryData(key, sanitizedBootstrap);
          hydratedAny = true;
        }
      } else if (row.kind === "thread") {
        const key = queries.threads.get.queryKey({ input: row.target });
        const keyId = serializedKey(key);
        if (liveKeys.has(keyId) || client.getQueryData(key) !== undefined) continue;
        client.setQueryData(key, trimThreadSnapshot(row.data));
        diskHydratedKeys.add(keyId);
        hydratedAny = true;
      }
    }
    return hydratedAny ? resolvedSpaceId : null;
  }

  /** Persists a live thread snapshot for the active user & space, gated by authEpoch. */
  async function persistThread(
    userId: string | null,
    spaceId: string | null,
    target: ChatTarget,
    snapshot: ThreadSnapshot,
  ): Promise<void> {
    if (!userId || !spaceId) return;
    const epoch = authEpoch;
    if (!isCurrent(epoch, userId)) return;
    const queries = spaceQueries(userId, spaceId);
    markLive(queries.threads.get.queryKey({ input: target }));
    const scope = spaceScopeKey(origin(), userId, spaceId);
    const record: CachedRecord = {
      key: threadRecordKey(scope, target),
      scope,
      userScope: userScopeKey(origin(), userId),
      kind: "thread",
      spaceId,
      target,
      schemaVersion: SCHEMA_VERSION,
      savedAt: now(),
      data: trimThreadSnapshot(snapshot),
    };
    if (!isCurrent(epoch, userId)) return;
    await bestEffort("persist thread snapshot to local cache", backend.put(record));
    void pruneUserThreads(epoch, userId, { key: record.key, savedAt: record.savedAt });
  }

  /** Persists a live space bootstrap for the active user & space, gated by authEpoch. */
  async function persistBootstrap(
    userId: string | null,
    spaceId: string | null,
    bootstrap: AppBootstrap,
  ): Promise<void> {
    if (!userId || !spaceId) return;
    const epoch = authEpoch;
    if (!isCurrent(epoch, userId)) return;
    markLive(spaceSeedKey(userId, spaceId));
    const scope = spaceScopeKey(origin(), userId, spaceId);
    const record: CachedRecord = {
      key: bootstrapRecordKey(scope),
      scope,
      userScope: userScopeKey(origin(), userId),
      kind: "bootstrap",
      spaceId,
      schemaVersion: SCHEMA_VERSION,
      savedAt: now(),
      data: sanitizeBootstrapForCache(bootstrap),
    };
    if (!isCurrent(epoch, userId)) return;
    await bestEffort("persist bootstrap to local cache", backend.put(record));
  }

  /** Drops the saved copies of chats that `gone` names, also from the sidebars that hold one. */
  async function forgetThreads(
    client: QueryClient,
    userId: string | null,
    gone: (spaceId: string, target: ChatTarget) => boolean,
  ): Promise<void> {
    if (!userId) return;
    const epoch = authEpoch;
    if (!isCurrent(epoch, userId)) return;
    const rows =
      (await bestEffort(
        "read local cache for removed chats",
        backend.getByUserScope(userScopeKey(origin(), userId)),
      )) ?? [];
    const holdsGone = ({ me, thread }: AppBootstrap) => {
      if (!thread) return false;
      if (thread.groupId) return gone(me.spaceId, { groupId: thread.groupId });
      return Boolean(thread.botId) && gone(me.spaceId, { botId: thread.botId! });
    };
    const goneKeys: string[] = [];
    for (const row of rows) {
      if (!isCurrent(epoch, userId)) return;
      if (row.kind === "thread") {
        if (gone(row.spaceId, row.target)) goneKeys.push(row.key);
        continue;
      }
      // Leaving the Space saves the sidebar in memory again, so the chat goes from both.
      for (const spaceId of [row.spaceId, null]) {
        const seedKey = spaceSeedKey(userId, spaceId);
        const seed = client.getQueryData(seedKey);
        if (seed && holdsGone(seed)) client.setQueryData(seedKey, { ...seed, thread: null });
      }
      if (holdsGone(row.data)) {
        const data = { ...row.data, thread: null };
        await bestEffort("drop removed chat from saved sidebar", backend.put({ ...row, data }));
      }
    }
    if (!isCurrent(epoch, userId)) return;
    const index = seedThreadIndex(rows);
    for (const key of goneKeys) index.delete(key);
    await bestEffort("drop removed chats from local cache", backend.deleteKeys(goneKeys));
  }

  /** Drops the saved copies of chats the server no longer lists in a Space it does list. */
  function forgetUnlistedThreads(
    client: QueryClient,
    userId: string | null,
    spaces: readonly Pick<Space, "id" | "bots" | "groups">[],
  ): Promise<void> {
    return forgetThreads(client, userId, (spaceId, target) => {
      const space = spaces.find((item) => item.id === spaceId);
      if (!space) return false;
      const listed = target.groupId ? space.groups : space.bots;
      return !listed.some(({ id }) => id === (target.groupId ?? target.botId));
    });
  }

  return {
    setUser,
    forgetThreads,
    forgetUnlistedThreads,
    markLive,
    isDiskHydrated,
    hydrateSpace,
    persistThread,
    persistBootstrap,
    getAuthEpoch: () => authEpoch,
  };
}

export const localCache = createLocalCache(createIndexedDbBackend());
const initialQueryUserId = getQueryUserId();
if (initialQueryUserId !== undefined) void localCache.setUser(initialQueryUserId);
onQueryUserChange((userId) => {
  void localCache.setUser(userId);
});
