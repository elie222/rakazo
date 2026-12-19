import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { chatHistoryRetentionDays, pruneChatHistory } from "./history-retention.js";

const NOW = new Date("2026-11-17T00:00:00.000Z");

type Fixture = {
  thread?: null;
  firstKeptSeq?: number;
  messageSeqs?: number[];
  eventIds?: string[];
  failChunk?: boolean;
  pinnedSeqs?: number[];
  cartedSeqs?: number[];
};

function database(fixture: Fixture = {}) {
  const thread = fixture.thread === null ? null : { id: "thread-1" };
  // One chunk is due; the next look finds nothing left.
  let pending = { messageSeqs: fixture.messageSeqs ?? [], eventIds: fixture.eventIds ?? [] };
  const tx = {
    $queryRaw: vi.fn(async () => (thread ? [thread] : [])),
    run: { findFirst: vi.fn(async () => null) },
    message: {
      findFirst: vi.fn(async () =>
        fixture.firstKeptSeq === undefined ? null : { seq: fixture.firstKeptSeq },
      ),
      findMany: vi.fn(async () =>
        pending.messageSeqs.map((seq) => ({
          id: `m${seq}`,
          seq,
          clientNonce: null,
          pinnedAt: fixture.pinnedSeqs?.includes(seq) ? NOW : null,
          cartedAt: fixture.cartedSeqs?.includes(seq) ? NOW : null,
        })),
      ),
      deleteMany: vi.fn(async () => ({ count: pending.messageSeqs.length })),
      aggregate: vi.fn(async () => ({ _min: { createdAt: null } })),
    },
    steeringMessage: {
      findFirst: vi.fn(async () => null),
    },
    event: {
      findMany: vi.fn(async () => pending.eventIds.map((id) => ({ id }))),
      deleteMany: vi.fn(async () => {
        pending = { ...pending, eventIds: [] };
        return { count: 0 };
      }),
    },
    thread: { update: vi.fn(async () => ({})) },
    prunedMessageNonce: { createMany: vi.fn(async () => ({ count: 0 })) },
  };
  tx.message.deleteMany.mockImplementation(async () => {
    const count = pending.messageSeqs.length;
    pending = { ...pending, messageSeqs: [] };
    return { count };
  });
  const prisma = {
    $queryRaw: vi.fn(async () => [{ id: "thread-1", spaceId: "space-1" }]),
    $transaction: vi.fn(async (run: (client: typeof tx) => Promise<number>) => {
      if (fixture.failChunk) throw new Error("lock timeout");
      return run(tx);
    }),
  };
  return { prisma: prisma as unknown as PrismaClient, tx, raw: prisma.$queryRaw };
}

describe("chatHistoryRetentionDays", () => {
  it("keeps history forever when unset or empty", () => {
    expect(chatHistoryRetentionDays({})).toBeNull();
    expect(chatHistoryRetentionDays({ CHAT_HISTORY_RETENTION_DAYS: "" })).toBeNull();
    expect(chatHistoryRetentionDays({ CHAT_HISTORY_RETENTION_DAYS: "  " })).toBeNull();
  });

  it("reads a whole number of days", () => {
    expect(chatHistoryRetentionDays({ CHAT_HISTORY_RETENTION_DAYS: " 180 " })).toBe(180);
    expect(chatHistoryRetentionDays({ CHAT_HISTORY_RETENTION_DAYS: "36500" })).toBe(36_500);
  });

  it.each(["0", "-3", "soon", "1.5", "30d", "1e2", "0x10", "36501", "999999999"])(
    "refuses %j instead of keeping history",
    (value) => {
      expect(() => chatHistoryRetentionDays({ CHAT_HISTORY_RETENTION_DAYS: value })).toThrow(
        /CHAT_HISTORY_RETENTION_DAYS/,
      );
    },
  );
});

describe("pruneChatHistory", () => {
  it("deletes a chat whose every message is past the window", async () => {
    const { prisma, tx } = database({ messageSeqs: [0, 1] });
    await pruneChatHistory(prisma, 30, NOW);
    expect(tx.message.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { threadId: "thread-1" } }),
    );
  });

  it("does not touch the chat's compaction state when only events are old", async () => {
    const { prisma, tx } = database({ firstKeptSeq: 0, eventIds: ["e1"] });
    await pruneChatHistory(prisma, 30, NOW);
    expect(tx.message.deleteMany).not.toHaveBeenCalled();
    expect(tx.thread.update).not.toHaveBeenCalled();
    expect(tx.event.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["e1"] } } });
  });

  it("records the pruning watermark when old messages go and a newer one stays", async () => {
    const { prisma, tx } = database({ firstKeptSeq: 2, messageSeqs: [0, 1] });
    await pruneChatHistory(prisma, 30, NOW);
    expect(tx.thread.update).toHaveBeenCalledWith({
      where: { id: "thread-1" },
      data: expect.objectContaining({ historyCompactedUpToSeq: 1, historyPrunedUpToSeq: 1 }),
    });
  });

  it("goes on to the next chat when one cannot be pruned", async () => {
    const { prisma, raw } = database({ failChunk: true });
    raw.mockResolvedValueOnce([
      { id: "thread-1", spaceId: "space-1" },
      { id: "thread-2", spaceId: "space-2" },
    ]);
    await expect(pruneChatHistory(prisma, 30, NOW)).resolves.toBe(0);
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
  });

  it("skips a chat deleted since it was listed", async () => {
    const { prisma, tx } = database({ thread: null, messageSeqs: [0] });
    expect(await pruneChatHistory(prisma, 30, NOW)).toBe(0);
    expect(tx.message.deleteMany).not.toHaveBeenCalled();
  });

  it("does not list chats again when the page is short", async () => {
    const { prisma, raw } = database({ firstKeptSeq: 1, messageSeqs: [0] });
    await pruneChatHistory(prisma, 30, NOW);
    expect(raw).toHaveBeenCalledTimes(1);
  });
});

it("signals the Space when retention removes a pinned message", async () => {
  const { prisma } = database({ messageSeqs: [1, 2], pinnedSeqs: [2] });
  const onChange = vi.fn(async () => {});

  await pruneChatHistory(prisma, 30, NOW, onChange);

  expect(onChange).toHaveBeenCalledExactlyOnceWith("space-1", "messagePins");
});

it("signals only the cart when retention deletes carted cards without pins", async () => {
  const { prisma } = database({ messageSeqs: [1, 2], cartedSeqs: [1, 2] });
  const onChange = vi.fn(async () => {});
  await pruneChatHistory(prisma, 30, NOW, onChange);
  expect(onChange).toHaveBeenCalledExactlyOnceWith("space-1", "cart");
});
