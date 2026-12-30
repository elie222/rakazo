import type { AppBootstrap, ThreadSnapshot } from "@rakazo/contracts";
import { modelGraph } from "@rakazo/core/node/test-model";
import { deferred } from "@rakazo/core/test-async";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { spaceQueries, spaceSeedKey } from "../query/query";
import type { CachedRecord, LocalCacheBackend } from "./local-cache";
import {
  createLocalCache,
  MAX_CACHED_MESSAGES,
  MAX_CACHED_THREADS,
  trimThreadSnapshot,
} from "./local-cache";

function memoryBackend() {
  const store = new Map<string, CachedRecord>();
  const backend: LocalCacheBackend = {
    async getByScope(scope) {
      return [...store.values()].filter((row) => row.scope === scope);
    },
    async getByUserScope(userScope) {
      return [...store.values()].filter((row) => row.userScope === userScope);
    },
    async put(record) {
      store.set(record.key, record);
    },
    async deleteKeys(keys) {
      for (const key of keys) store.delete(key);
    },
    async deleteUserScope(userScope) {
      for (const [key, row] of store) {
        if (row.userScope === userScope) store.delete(key);
      }
    },
    async clearAll() {
      store.clear();
    },
  };
  return { backend, store };
}

function thread(botId: string, count = 2, seqStart = 1): ThreadSnapshot {
  return {
    botId,
    threadId: `thread-${botId}`,
    cursor: seqStart + count - 1,
    olderCursor: null,
    messages: Array.from({ length: count }, (_, index) => ({
      id: `m-${botId}-${seqStart + index}`,
      threadId: `thread-${botId}`,
      seq: seqStart + index,
      role: "bot",
      blocks: [],
      createdAt: "2026-01-01T00:00:00Z",
    })),
  } as unknown as ThreadSnapshot;
}

describe("localCache", () => {
  it("hydrates persisted bootstrap and threads on cold start without overwriting live data", async () => {
    const { backend } = memoryBackend();
    const cache = createLocalCache(backend, { origin: () => "https://app.test" });
    await cache.setUser("user-a");
    await cache.persistBootstrap("user-a", "space-1", {
      bots: [],
      groups: [],
      botSections: [],
      spaces: [],
      me: { userId: "user-a", spaceId: "space-1" },
    } as unknown as AppBootstrap);
    await cache.persistThread("user-a", "space-1", { botId: "bot-1" }, thread("bot-1", 3, 1));

    // Simulate cold restart with fresh QueryClient and cache instance over same disk backend.
    const restarted = createLocalCache(backend, { origin: () => "https://app.test" });
    await restarted.setUser("user-a");
    const client = new QueryClient();
    const queries = spaceQueries("user-a", "space-1");
    // Live data arrived for bot-1 before disk hydration completed.
    const live = thread("bot-1", 3, 10);
    client.setQueryData(queries.threads.get.queryKey({ input: { botId: "bot-1" } }), live);
    restarted.markLive(queries.threads.get.queryKey({ input: { botId: "bot-1" } }));

    await restarted.hydrateSpace(client, "user-a", "space-1");

    expect(client.getQueryData(spaceSeedKey("user-a", "space-1"))).toBeDefined();
    expect(client.getQueryData(queries.threads.get.queryKey({ input: { botId: "bot-1" } }))).toBe(
      live,
    );
  });

  it("matches late IndexedDB reads after live data or sign-out (NoStaleDiskOverwrite, NoSignedOutData)", async () => {
    const { initial, follow } = await modelGraph("web-thread-cache");
    for (const race of [
      [],
      ["SignOut"],
      ["ServerNewMessage", "StartLiveFetch", "CommitLiveFetch"],
    ]) {
      const { backend, store } = memoryBackend();
      const readGate = deferred<void>();
      const captured = deferred<void>();
      const cache = createLocalCache(
        {
          ...backend,
          async getByScope(scope) {
            const rows = await backend.getByScope(scope);
            captured.resolve();
            await readGate.promise;
            return rows;
          },
        },
        { origin: () => "https://app.test" },
      );
      await cache.setUser("user-a");
      const writer = createLocalCache(backend, { origin: () => "https://app.test" });
      await writer.setUser("user-a");
      await writer.persistThread("user-a", "space-1", { botId: "bot-1" }, thread("bot-1", 1));
      const client = new QueryClient();
      const key = spaceQueries("user-a", "space-1").threads.get.queryKey({
        input: { botId: "bot-1" },
      });
      const hydrating = cache.hydrateSpace(client, "user-a", "space-1");
      await captured.promise;
      const pending = follow(initial(), "StartHydrate", ...race);
      if (race.includes("SignOut")) await cache.setUser(null);
      if (race.includes("CommitLiveFetch")) {
        client.setQueryData(key, thread("bot-1", 2));
        cache.markLive(key);
      }
      readGate.resolve();
      await hydrating;
      const expected = follow(pending, "CommitHydrate").state;
      expect(client.getQueryData<ThreadSnapshot>(key)?.cursor ?? 0).toBe(expected.memSeq);
      expect(store.size > 0).toBe(expected.diskPresent);
      expect(cache.getAuthEpoch()).toBe(expected.authEpoch);
    }
  });

  it("trims cached thread snapshots to MAX_CACHED_MESSAGES and preserves olderCursor", () => {
    const big = thread("bot-big", MAX_CACHED_MESSAGES + 15, 1);
    const trimmed = trimThreadSnapshot(big);
    expect(trimmed.messages).toHaveLength(MAX_CACHED_MESSAGES);
    expect(trimmed.messages[0]?.seq).toBe(16);
    expect(trimmed.olderCursor).toBe(16);
  });

  it("strips protected credential/answer/detail fields from secret ask blocks", () => {
    const withSecret = {
      ...thread("bot-secret", 1, 1),
      messages: [
        {
          id: "m-1",
          threadId: "thread-bot-secret",
          seq: 1,
          role: "bot",
          blocks: [
            {
              kind: "ask",
              id: "ask-1",
              input: "secret",
              prompt: "Enter API key",
              credential: { origin: "https://secret.example", username: "admin" },
              answer: "super-secret-value",
              detail: "private detail",
            },
          ],
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
    } as unknown as ThreadSnapshot;
    const trimmed = trimThreadSnapshot(withSecret);
    const block = trimmed.messages[0]?.blocks[0] as Record<string, unknown>;
    expect(block.prompt).toBe("Enter API key");
    expect(block.credential).toBeUndefined();
    expect(block.answer).toBeUndefined();
    expect(block.detail).toBeUndefined();
  });

  it("wipes persisted entries when a fresh signed-out page confirms setUser(null)", async () => {
    const { backend, store } = memoryBackend();
    const cache = createLocalCache(backend, { origin: () => "https://app.test" });
    await cache.setUser("user-a");
    await cache.persistThread("user-a", "space-1", { botId: "bot-1" }, thread("bot-1"));
    expect(store.size).toBe(1);

    // Fresh cache instance starts with activeUserId = null (e.g. session revoked while app closed).
    const fresh = createLocalCache(backend, { origin: () => "https://app.test" });
    await fresh.setUser(null);
    expect(store.size).toBe(0);
  });

  it("drops the saved copies of chats a listed Space no longer has", async () => {
    const { backend, store } = memoryBackend();
    const cache = createLocalCache(backend, { origin: () => "https://app.test" });
    await cache.setUser("user-a");
    const client = new QueryClient();
    const sidebar = {
      me: { userId: "user-a", spaceId: "space-1" },
      thread: thread("bot-gone"),
    } as unknown as AppBootstrap;
    client.setQueryData(spaceSeedKey("user-a", "space-1"), sidebar);
    await cache.persistBootstrap("user-a", "space-1", sidebar);
    for (const target of [
      { botId: "bot-gone" },
      { botId: "bot-kept" },
      { groupId: "group-gone" },
      { groupId: "group-kept" },
    ])
      await cache.persistThread("user-a", "space-1", target, thread("bot"));
    await cache.persistThread("user-a", "space-unlisted", { botId: "bot-other" }, thread("bot"));

    await cache.forgetUnlistedThreads(client, "user-a", [
      { id: "space-1", bots: [{ id: "bot-kept" }], groups: [{ id: "group-kept" }] },
    ] as unknown as AppBootstrap["spaces"]);

    const rows = [...store.values()];
    expect(rows.flatMap((row) => (row.kind === "thread" ? [row.target] : []))).toEqual([
      { botId: "bot-kept" },
      { groupId: "group-kept" },
      { botId: "bot-other" },
    ]);
    expect(rows.find((row) => row.kind === "bootstrap")?.data.thread).toBeNull();
    expect(client.getQueryData(spaceSeedKey("user-a", "space-1"))?.thread).toBeNull();
  });

  it("evicts oldest threads beyond MAX_CACHED_THREADS", async () => {
    let tick = 1000;
    const { backend, store } = memoryBackend();
    const cache = createLocalCache(backend, {
      origin: () => "https://app.test",
      now: () => ++tick,
    });
    await cache.setUser("user-a");
    for (let i = 0; i < MAX_CACHED_THREADS + 5; i++) {
      await cache.persistThread("user-a", "space-1", { botId: `bot-${i}` }, thread(`bot-${i}`));
    }
    await vi.waitFor(() => {
      expect(store.size).toBe(MAX_CACHED_THREADS);
    });
    expect([...store.keys()].some((key) => key.endsWith("thread:bot:bot-0"))).toBe(false);
    expect(
      [...store.keys()].some((key) => key.endsWith(`thread:bot:bot-${MAX_CACHED_THREADS + 4}`)),
    ).toBe(true);
  });

  it("does not scan all user threads on every persistThread write when below the cap", async () => {
    const { backend } = memoryBackend();
    const getByUserScope = vi.spyOn(backend, "getByUserScope");
    const cache = createLocalCache(backend, { origin: () => "https://app.test" });
    await cache.setUser("user-a");

    // First write seeds the in-memory index once; subsequent writes below MAX_CACHED_THREADS
    // never re-scan IndexedDB.
    for (let i = 0; i < 10; i++) {
      await cache.persistThread("user-a", "space-1", { botId: `bot-${i}` }, thread(`bot-${i}`));
    }
    await vi.waitFor(() => {
      expect(getByUserScope).toHaveBeenCalledTimes(1);
    });

    // When hydrated via hydrateSpace(client, userId, null), the index is already seeded so
    // persistThread performs zero additional user-scope scans.
    getByUserScope.mockClear();
    const restarted = createLocalCache(backend, { origin: () => "https://app.test" });
    await restarted.setUser("user-a");
    await restarted.hydrateSpace(new QueryClient(), "user-a", null);
    expect(getByUserScope).toHaveBeenCalledTimes(1);
    await restarted.persistThread("user-a", "space-1", { botId: "bot-10" }, thread("bot-10"));
    await restarted.persistThread("user-a", "space-1", { botId: "bot-11" }, thread("bot-11"));
    expect(getByUserScope).toHaveBeenCalledTimes(1);
  });
});
