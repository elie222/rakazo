import type { ThreadSnapshot } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SpaceQueries } from "../query/query";
import { queryClient, spaceQueries } from "../query/query";
import type { RpcClient } from "../query/rpc";
import {
  forgetClearedThread,
  PRELOADED_CHATS,
  prefetchThread,
  preloadTopChats,
  takeInflightThread,
} from "./preload-chats";

function fakeQueries(space: string): SpaceQueries {
  return {
    threads: {
      get: {
        queryKey: ({ input }: { input: { botId?: string; groupId?: string } }) => [
          space,
          "threads.get",
          input,
        ],
      },
    },
  } as unknown as SpaceQueries;
}

function snap(target: { botId?: string; groupId?: string }): ThreadSnapshot {
  return {
    ...target,
    threadId: `thread-${target.botId ?? target.groupId}`,
    cursor: 1,
    messages: [],
    olderCursor: null,
    run: null,
  } as unknown as ThreadSnapshot;
}

afterEach(() => {
  queryClient.clear();
});

describe("preload-chats", () => {
  it("does not keep a read that was under way when its chat was cleared", async () => {
    const pending = deferred<ThreadSnapshot>();
    const queries = spaceQueries("user", "space");
    const target = { botId: "bot-1" };
    const key = queries.threads.get.queryKey({ input: target });
    queryClient.setQueryData(key, snap(target));
    const rpc = { threads: { get: () => pending.promise } } as unknown as RpcClient;
    const read = prefetchThread(queries, rpc, target);
    await forgetClearedThread("user", "space", target);
    pending.resolve(snap(target));
    await read;
    expect(queryClient.getQueryData(key)).toBeUndefined();
  });

  it("keeps an open chat reading when the sidebar stops warming", async () => {
    const pending = deferred<ThreadSnapshot>();
    const queries = fakeQueries("space-open");
    const target = { botId: "bot-1" };
    const key = queries.threads.get.queryKey({ input: target });
    const sidebar = new AbortController();
    const get = vi.fn((_target: unknown, options?: { signal?: AbortSignal }) => {
      options?.signal?.addEventListener("abort", () => pending.reject(options.signal?.reason));
      return pending.promise;
    });
    const rpc = { threads: { get } } as unknown as RpcClient;
    const warming = preloadTopChats({ queries, rpc, targets: [target], signal: sidebar.signal });
    const open = takeInflightThread(key, new AbortController().signal);
    sidebar.abort();
    pending.resolve(snap(target));
    await expect(open).resolves.toEqual(snap(target));
    await expect(warming).resolves.toBe(false);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("coalesces concurrent prefetches and lets a switch attach via takeInflightThread", async () => {
    const pending = deferred<ThreadSnapshot>();
    const get = vi.fn(() => pending.promise);
    const rpc = { threads: { get } } as unknown as RpcClient;
    const queries = fakeQueries("space-coalesce");
    const target = { botId: "bot-1" };
    const key = queries.threads.get.queryKey({ input: target });

    const first = prefetchThread(queries, rpc, target);
    const second = prefetchThread(queries, rpc, target);
    const joined = takeInflightThread(key);
    expect(get).toHaveBeenCalledTimes(1);
    expect(joined).toBeDefined();

    const loaded = snap(target);
    pending.resolve(loaded);
    await expect(joined).resolves.toBe(loaded);
    await expect(first).resolves.toBe(loaded);
    await expect(second).resolves.toBe(loaded);
    expect(queryClient.getQueryData(key)).toBe(loaded);
    expect(takeInflightThread(key)).toBeUndefined();
  });

  it("warms up to PRELOADED_CHATS uncached targets in sidebar order without counting cached ones", async () => {
    const fetched: Array<{ botId?: string; groupId?: string }> = [];
    const rpc = {
      threads: {
        get: vi.fn(async (input: { botId?: string; groupId?: string }) => {
          fetched.push(input);
          return snap(input);
        }),
      },
    } as unknown as RpcClient;
    const queries = fakeQueries("space-preload");
    queryClient.setQueryData(
      queries.threads.get.queryKey({ input: { botId: "bot-cached" } }),
      snap({ botId: "bot-cached" }),
    );

    const extraTargets = Array.from({ length: PRELOADED_CHATS }, (_, index) => ({
      botId: `bot-${index + 1}`,
    }));
    const completed = await preloadTopChats({
      queries,
      rpc,
      targets: [
        { botId: "bot-cached" },
        { botId: "bot-pinned" },
        { groupId: "group-pinned" },
        ...extraTargets,
      ],
      signal: new AbortController().signal,
    });

    expect(completed).toBe(true);
    expect(fetched).toEqual([
      { botId: "bot-pinned" },
      { groupId: "group-pinned" },
      ...extraTargets.slice(0, PRELOADED_CHATS - 2),
    ]);
    expect(fetched).toHaveLength(PRELOADED_CHATS);
  });

  it.each([
    [1, 95, undefined],
    [2, 95, undefined],
    [1, 99, 99],
  ] as const)(
    "after dismissing 95 percent, cursor %i and reading %i yield warning %s",
    async (cursor, reading, expectedWarning) => {
      const pending = deferred<ThreadSnapshot>();
      const rpc = { threads: { get: () => pending.promise } } as unknown as RpcClient;
      const queries = fakeQueries(`space-disk-${cursor}-${reading}`);
      const target = { botId: "bot-1" };
      const key = queries.threads.get.queryKey({ input: target });
      const initial = {
        ...snap(target),
        computer: { botId: target.botId, diskFullPercent: 95 },
      } as ThreadSnapshot;
      queryClient.setQueryData(key, initial);
      const prefetched = prefetchThread(queries, rpc, target);
      const dismissed = {
        ...initial,
        computer: { ...initial.computer!, diskFullPercent: undefined },
      };
      queryClient.setQueryData(key, dismissed);
      const joined = takeInflightThread(key);
      pending.resolve({
        ...initial,
        cursor,
        computer: { ...initial.computer!, diskFullPercent: reading },
      });
      const expected = {
        ...initial,
        cursor,
        computer: { ...initial.computer!, diskFullPercent: expectedWarning },
      };
      await expect(joined).resolves.toEqual(expected);
      await expect(prefetched).resolves.toEqual(expected);
      expect(queryClient.getQueryData(key)).toEqual(expected);
    },
  );

  it("keeps a newly provisioned computer when a pending read returns the placeholder", async () => {
    const pending = deferred<ThreadSnapshot>();
    const rpc = { threads: { get: () => pending.promise } } as unknown as RpcClient;
    const queries = fakeQueries("space-provision");
    const target = { botId: "bot-1" };
    const key = queries.threads.get.queryKey({ input: target });
    const initial = {
      ...snap(target),
      computer: { ...target, state: "stopped" },
    } as ThreadSnapshot;
    queryClient.setQueryData(key, initial);
    const prefetched = prefetchThread(queries, rpc, target);
    const joined = takeInflightThread(key);
    const provisioned = {
      ...initial,
      computer: { ...target, state: "running", computerId: "computer-1" },
    } as ThreadSnapshot;
    queryClient.setQueryData(key, provisioned);
    pending.resolve(initial);
    await expect(joined).resolves.toEqual(provisioned);
    await expect(prefetched).resolves.toEqual(provisioned);
    expect(queryClient.getQueryData(key)).toEqual(provisioned);
  });

  it("accepts a remote disk dismissal without reviving a stopped run in an idle chat", async () => {
    const pending = deferred<ThreadSnapshot>();
    const rpc = { threads: { get: () => pending.promise } } as unknown as RpcClient;
    const queries = fakeQueries("space-idle");
    const target = { botId: "bot-1" };
    const key = queries.threads.get.queryKey({ input: target });
    const initial = {
      ...snap(target),
      computer: { ...target, diskFullPercent: 95, busyBotName: null },
    } as ThreadSnapshot;
    queryClient.setQueryData(key, initial);
    const prefetched = prefetchThread(queries, rpc, target);
    queryClient.setQueryData(key, { ...initial, cursor: 10 });
    pending.resolve({
      ...initial,
      cursor: 4,
      computer: { ...target, busyBotName: "Scout" },
    } as ThreadSnapshot);
    await expect(prefetched).resolves.toEqual({
      ...initial,
      cursor: 10,
      computer: { ...target, busyBotName: null },
    });
  });

  it("combines a live computer wake with a disk warning dismissed elsewhere", async () => {
    const pending = deferred<ThreadSnapshot>();
    const rpc = { threads: { get: () => pending.promise } } as unknown as RpcClient;
    const queries = fakeQueries("space-wake");
    const target = { botId: "bot-1" };
    const key = queries.threads.get.queryKey({ input: target });
    const initial = {
      ...snap(target),
      computer: { ...target, state: "suspended", diskFullPercent: 95 },
    } as ThreadSnapshot;
    queryClient.setQueryData(key, initial);
    const prefetched = prefetchThread(queries, rpc, target);
    queryClient.setQueryData(key, {
      ...initial,
      computer: { ...initial.computer!, state: "running" },
    });
    pending.resolve({ ...initial, computer: { ...target, state: "suspended" } } as ThreadSnapshot);
    await expect(prefetched).resolves.toEqual({
      ...initial,
      computer: { ...target, state: "running" },
    });
  });

  it("keeps the owner with a replacement lease when prefetch saw the gap between leases", async () => {
    const pending = deferred<ThreadSnapshot>();
    const rpc = { threads: { get: () => pending.promise } } as unknown as RpcClient;
    const queries = fakeQueries("space-lease");
    const target = { botId: "bot-1" };
    const key = queries.threads.get.queryKey({ input: target });
    const owner = { ...target, controlHolder: "user", controlBotId: target.botId };
    const initial = {
      ...snap(target),
      computer: { ...owner, controlLeaseId: "first" },
    } as ThreadSnapshot;
    queryClient.setQueryData(key, initial);
    const prefetched = prefetchThread(queries, rpc, target);
    const replacement = {
      ...initial,
      computer: { ...owner, controlLeaseId: "second" },
    } as ThreadSnapshot;
    queryClient.setQueryData(key, replacement);
    pending.resolve({
      ...initial,
      computer: { ...target, controlHolder: "none", controlBotId: null },
    } as ThreadSnapshot);
    await expect(prefetched).resolves.toEqual(replacement);
  });

  it.each([2, 3])(
    "keeps a takeover request until a newer response answers it (cursor %i)",
    async (cursor) => {
      const pending = deferred<ThreadSnapshot>();
      const rpc = { threads: { get: () => pending.promise } } as unknown as RpcClient;
      const queries = fakeQueries(`space-takeover-${cursor}`);
      const target = { botId: "bot-1" };
      const key = queries.threads.get.queryKey({ input: target });
      const initial = {
        ...snap(target),
        run: { id: "r1", status: "running" },
        computer: { busyBotName: "Scout", takeoverRequested: false },
      } as ThreadSnapshot;
      queryClient.setQueryData(key, initial);
      const prefetched = prefetchThread(queries, rpc, target);
      const waiting = {
        ...initial,
        cursor: 2,
        run: { id: "r1", status: "waiting_takeover" },
        computer: { busyBotName: null, takeoverRequested: true },
      } as ThreadSnapshot;
      queryClient.setQueryData(key, waiting);
      const response = { ...initial, cursor };
      pending.resolve(response);
      await expect(prefetched).resolves.toEqual(cursor === 2 ? waiting : response);
    },
  );

  it("fills in the run for newer progress when a chat joins a slow prefetch", async () => {
    const pending = deferred<ThreadSnapshot>();
    const rpc = { threads: { get: () => pending.promise } } as unknown as RpcClient;
    const queries = fakeQueries("space-progress");
    const target = { botId: "bot-1" };
    const key = queries.threads.get.queryKey({ input: target });
    const prefetched = prefetchThread(queries, rpc, target);
    const joined = takeInflightThread(key);
    const messages = [{ id: "progress:r1", runId: "r1" }];
    queryClient.setQueryData(key, { ...snap(target), cursor: 10, messages } as ThreadSnapshot);
    const run = { id: "r1", status: "running" };
    const computer = { busyBotName: "Scout" };
    pending.resolve({ ...snap(target), cursor: 4, run, computer } as ThreadSnapshot);
    const expected = { cursor: 10, messages, run, computer };
    await expect(joined).resolves.toMatchObject(expected);
    await expect(prefetched).resolves.toBe(queryClient.getQueryData(key));
  });

  it("refreshes unchanged computer status when only the transcript advanced", async () => {
    const pending = deferred<ThreadSnapshot>();
    const rpc = { threads: { get: () => pending.promise } } as unknown as RpcClient;
    const queries = fakeQueries("space-busy");
    const target = { botId: "bot-1" };
    const key = queries.threads.get.queryKey({ input: target });
    const run = { id: "r1", status: "running" };
    const initial = { ...snap(target), run, computer: { busyBotName: null } } as ThreadSnapshot;
    queryClient.setQueryData(key, initial);
    const prefetched = prefetchThread(queries, rpc, target);
    queryClient.setQueryData(key, { ...initial, cursor: 10 });
    const computer = { busyBotName: "Scout" };
    pending.resolve({ ...initial, cursor: 4, computer } as ThreadSnapshot);
    await expect(prefetched).resolves.toMatchObject({ cursor: 10, computer });
  });

  it("preserves a newer cached snapshot when a slower prefetch resolves with an older cursor", async () => {
    const pending = deferred<ThreadSnapshot>();
    const rpc = { threads: { get: vi.fn(() => pending.promise) } } as unknown as RpcClient;
    const queries = fakeQueries("space-stale");
    const target = { botId: "bot-1" };
    const key = queries.threads.get.queryKey({ input: target });

    const prefetched = prefetchThread(queries, rpc, target);
    const joined = takeInflightThread(key);
    const run = { id: "r1", status: "running" };
    const newer = {
      ...snap(target),
      cursor: 10,
      run,
      computer: { busyBotName: "Scout" },
    } as ThreadSnapshot;
    queryClient.setQueryData(key, newer);

    pending.resolve({
      ...snap(target),
      cursor: 4,
      run,
      computer: { busyBotName: null },
    } as ThreadSnapshot);
    await expect(prefetched).resolves.toBe(newer);
    await expect(joined).resolves.toBe(newer);

    expect(queryClient.getQueryData(key)).toBe(newer);
  });
});
