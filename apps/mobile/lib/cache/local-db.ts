const DB_NAME = "rakazo-cache-v1.db";
const DB_CACHE_SUBDIR = "local-cache-sqlite";
const FLUSH_DEBOUNCE_MS = 50;

export type LocalDbParam = string | number | null;

export type LocalDbConnection = {
  execSync(source: string): void;
  runSync(source: string, ...params: LocalDbParam[]): unknown;
  getFirstSync<T>(source: string, ...params: LocalDbParam[]): T | null;
  getAllSync<T>(source: string, ...params: LocalDbParam[]): T[];
  withTransactionSync(task: () => void): void;
};

type CacheWriteBudget = {
  /** Maximum total bytes across `budgetKinds` (defaults to `[kind]`). */
  totalBytes: number;
  /** Maximum entries allowed for this `kind`. */
  maxCount: number;
  /** Kinds counted toward `totalBytes` (defaults to `[kind]`). */
  budgetKinds?: readonly string[];
  /** Kinds eligible for eviction when over `totalBytes` (defaults to `budgetKinds ?? [kind]`). */
  evictableKinds?: readonly string[];
};

type LocalCacheEntry = {
  payload: string;
  byteSize: number;
  updatedAt: number;
};

type LocalCacheSetInput = {
  scope: string;
  kind: string;
  cacheKey: string;
  payload: string;
  byteSize?: number;
  budget: CacheWriteBudget;
  /** Optional predicate re-checked right before committing a deferred write. */
  guard?: () => boolean;
};

type PendingWrite = {
  scope: string;
  kind: string;
  cacheKey: string;
  payload: string;
  byteSize: number;
  updatedAt: number;
  budget: CacheWriteBudget;
  guard?: () => boolean;
};

type IdleScheduler = (run: () => void) => () => void;

export function initializeLocalCacheSchema(db: LocalDbConnection): void {
  db.execSync(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS cache_entries (
      scope TEXT NOT NULL,
      kind TEXT NOT NULL,
      cache_key TEXT NOT NULL,
      payload TEXT NOT NULL,
      byte_size INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (scope, kind, cache_key)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_cache_entries_kind_updated
      ON cache_entries (kind, updated_at);
  `);
}

function defaultIdleScheduler(run: () => void): () => void {
  let cancelled = false;
  let interactionHandle: { cancel?: () => void } | null = null;
  const timer = setTimeout(() => {
    if (cancelled) return;
    try {
      const rn = require("react-native") as {
        InteractionManager?: {
          runAfterInteractions?: (task: () => void) => { cancel?: () => void };
        };
      };
      if (typeof rn.InteractionManager?.runAfterInteractions === "function") {
        interactionHandle = rn.InteractionManager.runAfterInteractions(() => {
          if (!cancelled) run();
        });
        return;
      }
    } catch {
      // Non-RN runtime (Node/Vitest): flush directly once the debounce elapses.
    }
    run();
  }, FLUSH_DEBOUNCE_MS);
  return () => {
    cancelled = true;
    clearTimeout(timer);
    interactionHandle?.cancel?.();
  };
}

type ExpoSqliteModule = {
  openDatabaseSync?: (
    name: string,
    options?: Record<string, unknown>,
    directory?: string,
  ) => LocalDbConnection;
  deleteDatabaseSync?: (name: string, directory?: string) => void;
};

function resolveSqliteCacheDirectory(): string | null {
  try {
    const fs = require("expo-file-system") as {
      Directory?: new (...uris: unknown[]) => { uri?: string };
      Paths?: { cache?: unknown };
    };
    if (typeof fs.Directory !== "function" || !fs.Paths?.cache) return null;
    const uri = new fs.Directory(fs.Paths.cache, DB_CACHE_SUBDIR).uri;
    return typeof uri === "string" && uri.length > 0 ? uri : null;
  } catch {
    return null;
  }
}

export function openExpoSqlite(deps?: {
  sqlite?: ExpoSqliteModule | null;
  cacheDirectory?: string | null;
}): LocalDbConnection | null {
  try {
    // Store the cache DB under the OS cache directory so cached chat transcripts and inbox
    // snapshots stay excluded from iCloud/iTunes Backup and Android Auto Backup.
    const cacheDir =
      deps && "cacheDirectory" in deps ? deps.cacheDirectory : resolveSqliteCacheDirectory();
    if (!cacheDir) return null;
    // Lazy require so Node/Vitest and older dev clients lacking ExpoSQLite fall back cleanly.
    const sqlite =
      deps && "sqlite" in deps ? deps.sqlite : (require("expo-sqlite") as ExpoSqliteModule);
    if (typeof sqlite?.openDatabaseSync !== "function") return null;
    const db = sqlite.openDatabaseSync(DB_NAME, undefined, cacheDir);
    initializeLocalCacheSchema(db);
    // Clean up any DB left in the default backed-up Documents/files directory by earlier builds.
    try {
      sqlite.deleteDatabaseSync?.(DB_NAME);
    } catch {
      // Missing default-directory DB is the expected steady state.
    }
    return db;
  } catch {
    return null;
  }
}

function compositeKey(scope: string, kind: string, cacheKey: string): string {
  return JSON.stringify([scope, kind, cacheKey]);
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * WAL-mode SQLite KV store with composite primary key `(scope, kind, cache_key)`,
 * scroll-idle-gated batched writes, and automatic fallback when SQLite is unavailable.
 */
export function createLocalCacheDb(options?: {
  openDb?: () => LocalDbConnection | null;
  scheduleIdle?: IdleScheduler;
}) {
  const openDb = options?.openDb ?? openExpoSqlite;
  const scheduleIdle = options?.scheduleIdle ?? defaultIdleScheduler;

  let resolved = false;
  let connection: LocalDbConnection | null = null;
  let lastOrder = 0;
  let cancelScheduledFlush: (() => void) | null = null;
  const pendingWrites = new Map<string, PendingWrite>();

  function db(): LocalDbConnection | null {
    if (!resolved) {
      resolved = true;
      try {
        connection = openDb();
      } catch {
        connection = null;
      }
    }
    return connection;
  }

  function nextOrder(): number {
    lastOrder = Math.max(lastOrder + 1, Date.now());
    return lastOrder;
  }

  function cancelFlushTimer(): void {
    cancelScheduledFlush?.();
    cancelScheduledFlush = null;
  }

  function scheduleFlush(): void {
    cancelFlushTimer();
    cancelScheduledFlush = scheduleIdle(() => {
      cancelScheduledFlush = null;
      flush();
    });
  }

  function commitEntry(conn: LocalDbConnection, entry: PendingWrite): void {
    if (entry.guard && !entry.guard()) return;
    const { scope, kind, cacheKey, payload, byteSize, updatedAt, budget } = entry;
    const budgetKinds = budget.budgetKinds ?? [kind];
    const evictableKinds = budget.evictableKinds ?? budgetKinds;

    const countRow = conn.getFirstSync<{ count: number }>(
      `SELECT COUNT(*) AS count FROM cache_entries
       WHERE kind = ? AND NOT (scope = ? AND cache_key = ?)`,
      kind,
      scope,
      cacheKey,
    );
    const otherCount = countRow?.count ?? 0;
    if (otherCount >= budget.maxCount) {
      const toEvict = otherCount - budget.maxCount + 1;
      const oldest = conn.getAllSync<{ scope: string; cache_key: string }>(
        `SELECT scope, cache_key FROM cache_entries
         WHERE kind = ? AND NOT (scope = ? AND cache_key = ?)
         ORDER BY updated_at ASC LIMIT ?`,
        kind,
        scope,
        cacheKey,
        toEvict,
      );
      for (const row of oldest) {
        conn.runSync(
          `DELETE FROM cache_entries WHERE scope = ? AND kind = ? AND cache_key = ?`,
          row.scope,
          kind,
          row.cache_key,
        );
      }
    }

    const totalRow = conn.getFirstSync<{ total: number | null }>(
      `SELECT COALESCE(SUM(byte_size), 0) AS total FROM cache_entries
       WHERE kind IN (${placeholders(budgetKinds.length)})
         AND NOT (scope = ? AND kind = ? AND cache_key = ?)`,
      ...budgetKinds,
      scope,
      kind,
      cacheKey,
    );
    let total = totalRow?.total ?? 0;
    if (total + byteSize > budget.totalBytes) {
      if (evictableKinds.length === 0) return;
      const candidates = conn.getAllSync<{
        scope: string;
        kind: string;
        cache_key: string;
        byte_size: number;
      }>(
        `SELECT scope, kind, cache_key, byte_size FROM cache_entries
         WHERE kind IN (${placeholders(evictableKinds.length)})
           AND NOT (scope = ? AND kind = ? AND cache_key = ?)
         ORDER BY updated_at ASC`,
        ...evictableKinds,
        scope,
        kind,
        cacheKey,
      );
      const victims: typeof candidates = [];
      for (const candidate of candidates) {
        victims.push(candidate);
        total -= candidate.byte_size;
        if (total + byteSize <= budget.totalBytes) break;
      }
      if (total + byteSize > budget.totalBytes) return;
      for (const victim of victims) {
        conn.runSync(
          `DELETE FROM cache_entries WHERE scope = ? AND kind = ? AND cache_key = ?`,
          victim.scope,
          victim.kind,
          victim.cache_key,
        );
      }
    }

    conn.runSync(
      `INSERT OR REPLACE INTO cache_entries
         (scope, kind, cache_key, payload, byte_size, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      scope,
      kind,
      cacheKey,
      payload,
      byteSize,
      updatedAt,
    );
  }

  function flush(): void {
    cancelFlushTimer();
    if (pendingWrites.size === 0) return;
    const conn = db();
    const batch = [...pendingWrites.values()];
    pendingWrites.clear();
    if (!conn) return;
    try {
      conn.withTransactionSync(() => {
        for (const entry of batch) commitEntry(conn, entry);
      });
    } catch {
      // Cache persistence is best-effort; memory remains authoritative.
    }
  }

  return {
    isAvailable(): boolean {
      return db() !== null;
    },

    get(scope: string, kind: string, cacheKey: string): LocalCacheEntry | null {
      const key = compositeKey(scope, kind, cacheKey);
      const pending = pendingWrites.get(key);
      if (pending) {
        if (pending.guard && !pending.guard()) {
          pendingWrites.delete(key);
        } else {
          return {
            payload: pending.payload,
            byteSize: pending.byteSize,
            updatedAt: pending.updatedAt,
          };
        }
      }
      const conn = db();
      if (!conn) return null;
      try {
        const row = conn.getFirstSync<{
          payload: string;
          byte_size: number;
          updated_at: number;
        }>(
          `SELECT payload, byte_size, updated_at FROM cache_entries
           WHERE scope = ? AND kind = ? AND cache_key = ?`,
          scope,
          kind,
          cacheKey,
        );
        if (!row) return null;
        return { payload: row.payload, byteSize: row.byte_size, updatedAt: row.updated_at };
      } catch {
        return null;
      }
    },

    /** Queues a scroll-idle-gated write; returns false if SQLite is unavailable. */
    set(input: LocalCacheSetInput): boolean {
      if (!db()) return false;
      const byteSize = input.byteSize ?? utf8Bytes(input.payload);
      const key = compositeKey(input.scope, input.kind, input.cacheKey);
      pendingWrites.set(key, {
        scope: input.scope,
        kind: input.kind,
        cacheKey: input.cacheKey,
        payload: input.payload,
        byteSize,
        updatedAt: nextOrder(),
        budget: input.budget,
        guard: input.guard,
      });
      scheduleFlush();
      return true;
    },

    remove(scope: string, kind: string, cacheKey: string): void {
      pendingWrites.delete(compositeKey(scope, kind, cacheKey));
      const conn = db();
      if (!conn) return;
      try {
        conn.runSync(
          `DELETE FROM cache_entries WHERE scope = ? AND kind = ? AND cache_key = ?`,
          scope,
          kind,
          cacheKey,
        );
      } catch {}
    },

    removeByScope(scope: string, kind: string): void {
      for (const [key, pending] of pendingWrites) {
        if (pending.scope === scope && pending.kind === kind) pendingWrites.delete(key);
      }
      const conn = db();
      if (!conn) return;
      try {
        conn.runSync(`DELETE FROM cache_entries WHERE scope = ? AND kind = ?`, scope, kind);
      } catch {}
    },

    removeByCacheKey(kind: string, cacheKey: string): void {
      for (const [key, pending] of pendingWrites) {
        if (pending.kind === kind && pending.cacheKey === cacheKey) pendingWrites.delete(key);
      }
      const conn = db();
      if (!conn) return;
      try {
        conn.runSync(`DELETE FROM cache_entries WHERE kind = ? AND cache_key = ?`, kind, cacheKey);
      } catch {}
    },

    removeUnlisted(scope: string, kind: string, keepCacheKeys: readonly string[]): void {
      const keep = new Set(keepCacheKeys);
      for (const [key, pending] of pendingWrites) {
        if (pending.scope === scope && pending.kind === kind && !keep.has(pending.cacheKey)) {
          pendingWrites.delete(key);
        }
      }
      const conn = db();
      if (!conn) return;
      try {
        if (keepCacheKeys.length === 0) {
          conn.runSync(`DELETE FROM cache_entries WHERE scope = ? AND kind = ?`, scope, kind);
          return;
        }
        conn.runSync(
          `DELETE FROM cache_entries
           WHERE scope = ? AND kind = ? AND cache_key NOT IN (${placeholders(keepCacheKeys.length)})`,
          scope,
          kind,
          ...keepCacheKeys,
        );
      } catch {}
    },

    clearKinds(kinds: readonly string[]): void {
      if (kinds.length === 0) return;
      const kindSet = new Set(kinds);
      for (const [key, pending] of pendingWrites) {
        if (kindSet.has(pending.kind)) pendingWrites.delete(key);
      }
      const conn = db();
      if (!conn) return;
      try {
        conn.runSync(
          `DELETE FROM cache_entries WHERE kind IN (${placeholders(kinds.length)})`,
          ...kinds,
        );
      } catch {}
    },

    flushPendingWrites: flush,

    pendingWriteCount(): number {
      return pendingWrites.size;
    },

    /** Test helper to swap or reset the underlying connection. */
    setConnectionForTests(next: LocalDbConnection | null | undefined): void {
      cancelFlushTimer();
      pendingWrites.clear();
      lastOrder = 0;
      if (next === undefined) {
        resolved = false;
        connection = null;
      } else {
        resolved = true;
        connection = next;
        if (next) initializeLocalCacheSchema(next);
      }
    },
  };
}

export const localCacheDb = createLocalCacheDb();
