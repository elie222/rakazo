import { createHash } from "node:crypto";
import type { BackgroundJob } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { describe, expect, it, vi } from "vitest";
import { createHindsightProvider } from "../providers/memory/hindsight/hindsight-memory-provider.js";
import {
  purgeClearedConversationMemory,
  retryConversationMemoryPurge,
} from "./conversation-memory-cleanup.js";
import type { MemoryProviderResolver } from "./memory-provider-factory.js";

const payload = {
  spaceId: "space-1",
  userId: "user-1",
  botId: "bot-1",
  threadId: "deleted-thread",
  generations: [2, 3],
  connectionIdentity: "original-connection",
};

function fixture(connectionIdentity = payload.connectionIdentity) {
  const purgeHistory = vi.fn(async (_request: { generations: number[] }, _context: unknown) => ({
    ok: true as boolean,
    error: "provider unavailable",
  }));
  const resolve = vi.fn(async () => ({
    provider: { connectionIdentity, purgeHistory, conversationStorage: "session" },
  }));
  const deps = {
    jobs: {
      enqueue: vi.fn(async (_job: BackgroundJob) => undefined),
      enqueueManyIn: vi.fn(async (_tx: unknown, _jobs: readonly BackgroundJob[]) => undefined),
      cancel: vi.fn(async (_key: string) => undefined),
    },
    memoryProviders: { resolve } as unknown as MemoryProviderResolver,
  };
  return { deps, purgeHistory, resolve };
}

it("clears every session after repeated automatic pruning and leaves the next generation alone", async () => {
  const { deps, purgeHistory } = fixture();
  const { userId, spaceId, botId, threadId } = payload;
  const slow = deferred();
  purgeHistory.mockImplementation(async ({ generations }) => {
    if (generations.includes(2)) await slow.promise;
    return { ok: true, error: "" };
  });
  await purgeClearedConversationMemory(
    { ...deps, prisma: {} as never },
    {
      userId,
      spaceId,
      botId,
      operationId: "clear",
      traceId: "clear",
      signal: new AbortController().signal,
    },
    { kind: "bot", botId, threadId },
    4,
  );
  const backups = deps.jobs.enqueueManyIn.mock.calls[0]![1];
  expect(deps.jobs.enqueueManyIn).toHaveBeenCalledBefore(purgeHistory);
  expect(backups.map((job) => job.payload)).toEqual([
    { ...payload, generations: [1, 2] },
    { ...payload, generations: [0] },
  ]);
  expect(purgeHistory.mock.calls[0]![0].generations).toEqual([3, 4]);
  expect(deps.jobs.cancel).not.toHaveBeenCalled();
  slow.resolve();
  await vi.waitFor(() => expect(deps.jobs.cancel).toHaveBeenCalledTimes(2));
  expect(deps.jobs.cancel.mock.calls.flat()).toEqual(backups.map((job) => job.replaceKey));
});

it("keeps a single delayed purge after a partial failure or a session deleted on retry", async () => {
  const { deps, purgeHistory } = fixture();
  const stopped = { ok: true, error: "", recheck: true };
  purgeHistory.mockResolvedValue(stopped);
  purgeHistory.mockResolvedValueOnce({ ...stopped, ok: false, error: "document unavailable" });
  const before = Date.now();
  await expect(retryConversationMemoryPurge(deps, payload)).rejects.toThrow("document unavailable");
  await retryConversationMemoryPurge(deps, payload);
  const check = { ...payload, recheck: true as const };
  await retryConversationMemoryPurge(deps, check);
  const [first, retry] = deps.jobs.enqueue.mock.calls;
  expect(deps.jobs.enqueue).toHaveBeenCalledTimes(2);
  expect(first![0]).toMatchObject({
    name: "memory.purge-history",
    payload: check,
    replaceKey: retry![0].replaceKey,
  });
  expect(first![0].availableAt!.getTime()).toBeGreaterThan(before);
});

it.each([true, undefined])(
  "logs a deleted bot's facts only when they stay (%s)",
  async (deletes) => {
    const { deps, purgeHistory } = fixture();
    const provider = {
      purgeHistory,
      describe: () => ({ id: "memory", capabilities: { deletesBotStore: deletes } }),
    };
    deps.memoryProviders.resolve = async () => ({ provider }) as never;
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    const { userId, spaceId, botId, threadId } = payload;
    await purgeClearedConversationMemory(
      { ...deps, prisma: {} as never },
      { userId, spaceId, operationId: "", traceId: "", signal: new AbortController().signal },
      { kind: "bot", botId, threadId, botDeleted: true },
      0,
    );
    installLogger(createLogger({ service: "test", level: "off", sinks: [] }));
    expect(sink.events.map((event) => event.level)).toEqual(deletes ? [] : ["warn"]);
  },
);

describe("retryConversationMemoryPurge", () => {
  it("tells the provider when the bot itself is gone", async () => {
    const { deps, purgeHistory } = fixture();
    await retryConversationMemoryPurge(deps, { ...payload, botDeleted: true });
    expect(purgeHistory.mock.calls[0]![0]).toMatchObject({ botDeleted: true });
  });

  it("purges captured generations after deletion without looking up the old thread or run", async () => {
    const { deps, purgeHistory, resolve } = fixture();
    await retryConversationMemoryPurge(deps, payload);
    expect(resolve).toHaveBeenCalledWith(payload.spaceId, { retryOnFailure: true });
    expect(purgeHistory).toHaveBeenCalledWith(
      { botId: payload.botId, threadId: payload.threadId, generations: [2, 3] },
      expect.objectContaining({
        spaceId: payload.spaceId,
        userId: payload.userId,
        botId: payload.botId,
      }),
    );
  });

  it("retries a pre-upgrade purge bound to the saved trailing-slash URL", async () => {
    const baseUrl = "http://127.0.0.1:8888/";
    const legacy = createHash("sha256")
      .update(JSON.stringify(["version-1", baseUrl]))
      .digest("hex");
    const provider = createHindsightProvider({ mode: "local", baseUrl }, {}, "version-1");
    const { deps, purgeHistory } = fixture(provider.connectionIdentity);
    await retryConversationMemoryPurge(deps, { ...payload, connectionIdentity: legacy });
    expect(purgeHistory).toHaveBeenCalledTimes(1);
  });

  it("never sends the old purge through a replacement connection", async () => {
    const { deps, purgeHistory } = fixture("replacement-connection");
    await retryConversationMemoryPurge(deps, payload);
    expect(purgeHistory).not.toHaveBeenCalled();
  });

  it("throws incomplete cleanup so the native queue retries it", async () => {
    const { deps, purgeHistory } = fixture();
    purgeHistory.mockResolvedValueOnce({ ok: false, error: "provider unavailable" });
    await expect(retryConversationMemoryPurge(deps, payload)).rejects.toThrow(
      "provider unavailable",
    );
    await expect(retryConversationMemoryPurge(deps, payload)).resolves.toBeUndefined();
    expect(purgeHistory).toHaveBeenCalledTimes(2);
  });
});
