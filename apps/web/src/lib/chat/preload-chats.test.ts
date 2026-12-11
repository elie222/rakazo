import type { ThreadSnapshot } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SpaceQueries } from "../query/query";
import { queryClient } from "../query/query";
import type { RpcClient } from "../query/rpc";
import {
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

  it("preloads pinned chats first, skips active/snoozed/cached chats, and caps at PRELOADED_CHATS", async () => {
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

    await preloadTopChats({
      queries,
      rpc,
      bots: [
        { id: "bot-active", pinned: true, snoozedUntil: null },
        { id: "bot-snoozed", pinned: true, snoozedUntil: "2099-01-01T00:00:00.000Z" },
        { id: "bot-cached", pinned: false, snoozedUntil: null },
        { id: "bot-1", pinned: false, snoozedUntil: null },
        { id: "bot-pinned", pinned: true, snoozedUntil: null },
        { id: "bot-2", pinned: false, snoozedUntil: null },
        { id: "bot-3", pinned: false, snoozedUntil: null },
        { id: "bot-4", pinned: false, snoozedUntil: null },
      ],
      groups: [{ id: "group-pinned", pinned: true, snoozedUntil: null }],
      activeBotId: "bot-active",
      signal: new AbortController().signal,
    });

    expect(fetched).toEqual([
      { botId: "bot-pinned" },
      { groupId: "group-pinned" },
      { botId: "bot-1" },
    ]);
    expect(fetched.length).toBeLessThanOrEqual(PRELOADED_CHATS);
  });
});
