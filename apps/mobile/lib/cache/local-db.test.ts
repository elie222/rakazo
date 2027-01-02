import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { LocalDbConnection, LocalDbParam } from "./local-db";
import { createLocalCacheDb, initializeLocalCacheSchema, openExpoSqlite } from "./local-db";

function createMemorySqliteConnection(): { db: LocalDbConnection; raw: DatabaseSync } {
  const raw = new DatabaseSync(":memory:");
  const db: LocalDbConnection = {
    execSync(source) {
      raw.exec(source);
    },
    runSync(source, ...params: LocalDbParam[]) {
      return raw.prepare(source).run(...params);
    },
    getFirstSync<T>(source: string, ...params: LocalDbParam[]) {
      return (raw.prepare(source).get(...params) as T | undefined) ?? null;
    },
    getAllSync<T>(source: string, ...params: LocalDbParam[]) {
      return raw.prepare(source).all(...params) as T[];
    },
    withTransactionSync(task) {
      raw.exec("BEGIN");
      try {
        task();
        raw.exec("COMMIT");
      } catch (error) {
        raw.exec("ROLLBACK");
        throw error;
      }
    },
  };
  initializeLocalCacheSchema(db);
  return { db, raw };
}

function createManualScheduler() {
  let pending: (() => void) | null = null;
  let scheduledCount = 0;
  return {
    schedule(run: () => void) {
      scheduledCount += 1;
      pending = run;
      return () => {
        if (pending === run) pending = null;
      };
    },
    runNext() {
      const next = pending;
      pending = null;
      next?.();
    },
    get scheduledCount() {
      return scheduledCount;
    },
    get hasPending() {
      return pending !== null;
    },
  };
}

describe("local-db", () => {
  it("falls back cleanly when SQLite is unavailable or fails to open", () => {
    const unavailable = createLocalCacheDb({ openDb: () => null });
    expect(unavailable.isAvailable()).toBe(false);
    expect(
      unavailable.set({
        scope: "s1",
        kind: "saved-thread",
        cacheKey: "bot:a",
        payload: "{}",
        budget: { totalBytes: 1024, maxCount: 10 },
      }),
    ).toBe(false);
    expect(unavailable.get("s1", "saved-thread", "bot:a")).toBeNull();
    unavailable.remove("s1", "saved-thread", "bot:a");
    unavailable.removeByScope("s1", "saved-thread");
    unavailable.removeByCacheKey("saved-thread", "bot:a");
    unavailable.removeUnlisted("s1", "saved-thread", ["bot:a"]);
    unavailable.clearKinds(["saved-thread"]);
    unavailable.flushPendingWrites();

    const throwing = createLocalCacheDb({
      openDb: () => {
        throw new Error("Native module ExpoSQLite not found");
      },
    });
    expect(throwing.isAvailable()).toBe(false);
    expect(throwing.get("s1", "saved-thread", "bot:a")).toBeNull();
  });

  it("defers SQLite writes until idle while serving queued writes immediately and coalescing updates", () => {
    const { db, raw } = createMemorySqliteConnection();
    const scheduler = createManualScheduler();
    const store = createLocalCacheDb({ openDb: () => db, scheduleIdle: scheduler.schedule });

    expect(store.isAvailable()).toBe(true);
    expect(
      store.set({
        scope: "scope-a",
        kind: "saved-thread",
        cacheKey: "bot:1",
        payload: '{"v":1}',
        budget: { totalBytes: 10_000, maxCount: 10 },
      }),
    ).toBe(true);
    // Coalesces rapid updates to the same composite key before flush.
    store.set({
      scope: "scope-a",
      kind: "saved-thread",
      cacheKey: "bot:1",
      payload: '{"v":2}',
      budget: { totalBytes: 10_000, maxCount: 10 },
    });

    // Not written to SQLite yet while scroll/interactions are active.
    expect((raw.prepare("SELECT COUNT(*) AS c FROM cache_entries").get() as { c: number }).c).toBe(
      0,
    );
    // Read-your-own-writes still returns the latest queued payload immediately.
    expect(store.get("scope-a", "saved-thread", "bot:1")?.payload).toBe('{"v":2}');
    expect(store.pendingWriteCount()).toBe(1);

    scheduler.runNext();
    expect(store.pendingWriteCount()).toBe(0);
    expect((raw.prepare("SELECT COUNT(*) AS c FROM cache_entries").get() as { c: number }).c).toBe(
      1,
    );
    expect(store.get("scope-a", "saved-thread", "bot:1")?.payload).toBe('{"v":2}');
  });

  it("drops deferred writes when their guard fails or when removed before flush", () => {
    const { db, raw } = createMemorySqliteConnection();
    const scheduler = createManualScheduler();
    const store = createLocalCacheDb({ openDb: () => db, scheduleIdle: scheduler.schedule });

    let valid = true;
    store.set({
      scope: "https://api.example.test",
      kind: "inbox-account",
      cacheKey: "user-1",
      payload: '{"guarded":true}',
      budget: { totalBytes: 10_000, maxCount: 10 },
      guard: () => valid,
    });
    store.set({
      scope: "https://api.example.test",
      kind: "inbox-account",
      cacheKey: "user-2",
      payload: '{"removed":true}',
      budget: { totalBytes: 10_000, maxCount: 10 },
    });

    valid = false;
    expect(store.get("https://api.example.test", "inbox-account", "user-1")).toBeNull();
    store.remove("https://api.example.test", "inbox-account", "user-2");

    scheduler.runNext();
    expect((raw.prepare("SELECT COUNT(*) AS c FROM cache_entries").get() as { c: number }).c).toBe(
      0,
    );
  });

  it("enforces per-kind count limits and total byte budgets without evicting protected kinds", () => {
    const { db } = createMemorySqliteConnection();
    const scheduler = createManualScheduler();
    const store = createLocalCacheDb({ openDb: () => db, scheduleIdle: scheduler.schedule });

    const inboxBudget = {
      totalBytes: 250,
      maxCount: 2,
      budgetKinds: ["saved-inbox", "saved-thread"],
      evictableKinds: ["saved-thread"],
    };
    const threadBudget = {
      totalBytes: 250,
      maxCount: 2,
      budgetKinds: ["saved-inbox", "saved-thread"],
      evictableKinds: ["saved-thread"],
    };

    // Save a protected inbox entry (100 bytes).
    store.set({
      scope: "s1",
      kind: "saved-inbox",
      cacheKey: "inbox",
      payload: "i".repeat(100),
      budget: inboxBudget,
    });
    // Save two threads (60 bytes each -> total 220 <= 250).
    store.set({
      scope: "s1",
      kind: "saved-thread",
      cacheKey: "bot:1",
      payload: "a".repeat(60),
      budget: threadBudget,
    });
    store.set({
      scope: "s1",
      kind: "saved-thread",
      cacheKey: "bot:2",
      payload: "b".repeat(60),
      budget: threadBudget,
    });
    store.flushPendingWrites();

    // A third thread (120 bytes) exceeds both maxCount (2) and totalBytes (250):
    // both older threads are evicted, while the protected saved-inbox stays intact.
    store.set({
      scope: "s1",
      kind: "saved-thread",
      cacheKey: "bot:3",
      payload: "c".repeat(120),
      budget: threadBudget,
    });
    store.flushPendingWrites();

    expect(store.get("s1", "saved-inbox", "inbox")?.payload).toBe("i".repeat(100));
    expect(store.get("s1", "saved-thread", "bot:1")).toBeNull();
    expect(store.get("s1", "saved-thread", "bot:2")).toBeNull();
    expect(store.get("s1", "saved-thread", "bot:3")?.payload).toBe("c".repeat(120));

    // A thread that cannot fit even after evicting all evictable threads is skipped.
    store.set({
      scope: "s1",
      kind: "saved-thread",
      cacheKey: "bot:huge",
      payload: "x".repeat(200),
      budget: threadBudget,
    });
    store.flushPendingWrites();
    expect(store.get("s1", "saved-thread", "bot:huge")).toBeNull();
    expect(store.get("s1", "saved-inbox", "inbox")?.payload).toBe("i".repeat(100));
  });

  it("supports scoped, key-wide, unlisted, and kind-level removals across pending and committed rows", () => {
    const { db } = createMemorySqliteConnection();
    const scheduler = createManualScheduler();
    const store = createLocalCacheDb({ openDb: () => db, scheduleIdle: scheduler.schedule });
    const budget = { totalBytes: 100_000, maxCount: 100 };

    store.set({ scope: "s1", kind: "saved-thread", cacheKey: "bot:keep", payload: "1", budget });
    store.set({ scope: "s1", kind: "saved-thread", cacheKey: "bot:drop", payload: "2", budget });
    store.set({ scope: "s2", kind: "saved-thread", cacheKey: "bot:drop", payload: "3", budget });
    store.set({ scope: "s1", kind: "saved-inbox", cacheKey: "inbox", payload: "4", budget });
    store.flushPendingWrites();

    // Queue another unlisted thread not yet flushed.
    store.set({ scope: "s1", kind: "saved-thread", cacheKey: "bot:queued", payload: "5", budget });

    store.removeUnlisted("s1", "saved-thread", ["bot:keep"]);
    expect(store.get("s1", "saved-thread", "bot:keep")?.payload).toBe("1");
    expect(store.get("s1", "saved-thread", "bot:drop")).toBeNull();
    expect(store.get("s1", "saved-thread", "bot:queued")).toBeNull();
    // Other scopes and kinds stay untouched.
    expect(store.get("s2", "saved-thread", "bot:drop")?.payload).toBe("3");
    expect(store.get("s1", "saved-inbox", "inbox")?.payload).toBe("4");

    // removeByCacheKey drops across all scopes for that kind.
    store.removeByCacheKey("saved-thread", "bot:drop");
    expect(store.get("s2", "saved-thread", "bot:drop")).toBeNull();

    // removeByScope drops all entries for one scope + kind.
    store.removeByScope("s1", "saved-thread");
    expect(store.get("s1", "saved-thread", "bot:keep")).toBeNull();
    expect(store.get("s1", "saved-inbox", "inbox")?.payload).toBe("4");

    // clearKinds wipes everything in the listed kinds.
    store.clearKinds(["saved-inbox", "saved-thread"]);
    expect(store.get("s1", "saved-inbox", "inbox")).toBeNull();
  });

  it("opens SQLite inside the cache directory, refuses when unavailable, and deletes any legacy default DB", () => {
    const { db } = createMemorySqliteConnection();
    const opened: Array<{ name: string; options: unknown; directory: string | undefined }> = [];
    const deleted: Array<{ name: string; directory: string | undefined }> = [];
    const sqlite = {
      openDatabaseSync(name: string, options?: Record<string, unknown>, directory?: string) {
        opened.push({ name, options, directory });
        return db;
      },
      deleteDatabaseSync(name: string, directory?: string) {
        deleted.push({ name, directory });
        throw new Error("Database not found");
      },
    };

    // Never fall back to expo-sqlite's default (cloud-backed-up) Documents/files directory.
    expect(openExpoSqlite({ sqlite, cacheDirectory: null })).toBeNull();
    expect(opened).toEqual([]);

    const conn = openExpoSqlite({
      sqlite,
      cacheDirectory: "file:///var/mobile/Library/Caches/local-cache-sqlite",
    });
    expect(conn).toBe(db);
    expect(opened).toEqual([
      {
        name: "rakazo-cache-v1.db",
        options: undefined,
        directory: "file:///var/mobile/Library/Caches/local-cache-sqlite",
      },
    ]);
    // Best-effort cleanup of any legacy DB in the default directory ignores missing-file errors.
    expect(deleted).toEqual([{ name: "rakazo-cache-v1.db", directory: undefined }]);
  });
});
