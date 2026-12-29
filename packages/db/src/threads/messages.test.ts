import { describe, expect, it, vi } from "vitest";
import type { Prisma, PrismaClient } from "../database/client.js";
import {
  createThreadMessage,
  createThreadMessageInTransaction,
  inboundHistorySources,
  loadCurrentRunImageMessages,
  loadRunHistory,
  loadRunHistoryMessages,
  loadRunSourceAttachmentMessages,
  RunHistoryWriteError,
} from "./messages.js";

function transaction() {
  return {
    thread: { update: vi.fn().mockResolvedValue({ nextMessageSeq: 1, spaceId: "space-1" }) },
    run: { findUnique: vi.fn().mockResolvedValue({ status: "running" }) },
    message: { create: vi.fn().mockResolvedValue({ id: "message-1" }) },
    $queryRaw: vi.fn().mockResolvedValue([]),
    $executeRaw: vi.fn().mockResolvedValue(0),
  };
}

/** The statement that marked the chat unread for the Space's members, if any. */
function unreadFanOut(tx: ReturnType<typeof transaction>) {
  return tx.$executeRaw.mock.calls.find(([sql]) => sql.text.includes("INSERT INTO thread_reads"));
}

/** The statement that moved the writer's own read position, if any. */
function authorRead(tx: ReturnType<typeof transaction>) {
  return tx.$executeRaw.mock.calls.find(([sql]) => sql.text.includes("UPDATE thread_reads"));
}

describe("createThreadMessageInTransaction", () => {
  it("marks the chat read for the person who wrote in it, up to their message", async () => {
    const tx = transaction();
    tx.thread.update.mockResolvedValue({ nextMessageSeq: 23, spaceId: "space-1" });
    await createThreadMessageInTransaction(tx as unknown as Prisma.TransactionClient, {
      threadId: "thread-1",
      role: "user",
      blocks: [{ kind: "text", text: "Thanks, that works" }],
      authorUserId: "user-a",
    });
    const values = authorRead(tx)?.[0].values.slice(0, 3);
    expect(values).toEqual([22, "thread-1", "user-a"]);
    expect(unreadFanOut(tx)).toBe(authorRead(tx));
    // Read, enter and restore the transaction scope once for both writes.
    expect(tx.$queryRaw).toHaveBeenCalledTimes(3);

    const bot = transaction();
    await createThreadMessageInTransaction(bot as unknown as Prisma.TransactionClient, {
      threadId: "thread-1",
      role: "bot",
      blocks: [{ kind: "text", text: "Done" }],
    });
    expect(authorRead(bot)).toBeUndefined();

    const anonymous = transaction();
    await createThreadMessageInTransaction(anonymous as unknown as Prisma.TransactionClient, {
      threadId: "thread-1",
      role: "user",
      blocks: [{ kind: "text", text: "From a webhook" }],
    });
    expect(authorRead(anonymous)).toBeUndefined();
  });

  it("allows an automated bot message to opt out of unread without changing the default", async () => {
    const silent = transaction();
    await createThreadMessageInTransaction(silent as unknown as Prisma.TransactionClient, {
      threadId: "thread-1",
      role: "bot",
      blocks: [{ kind: "steps", steps: [{ label: "Checked status", count: 1 }] }],
      markUnread: false,
    });
    expect(unreadFanOut(silent)).toBeUndefined();

    const visible = transaction();
    await createThreadMessageInTransaction(visible as unknown as Prisma.TransactionClient, {
      threadId: "thread-1",
      role: "bot",
      blocks: [{ kind: "text", text: "Daily report ready" }],
    });
    expect(unreadFanOut(visible)).toBeDefined();
  });

  it("marks a person's message unread for everyone else in the Space, not them", async () => {
    const tx = transaction();
    await createThreadMessageInTransaction(tx as unknown as Prisma.TransactionClient, {
      threadId: "thread-1",
      role: "user",
      blocks: [{ kind: "text", text: "Saturday works" }],
      authorUserId: "user-a",
    });
    const values = unreadFanOut(tx)?.[0].values.slice(-5);
    expect(values).toEqual(["thread-1", -1, "thread-1", "space-1", "user-a"]);

    const anonymous = transaction();
    await createThreadMessageInTransaction(anonymous as unknown as Prisma.TransactionClient, {
      threadId: "thread-1",
      role: "user",
      blocks: [{ kind: "text", text: "From a webhook" }],
    });
    expect(unreadFanOut(anonymous)).toBeUndefined();
  });

  it("rejects a cancelled run unless the terminal echo opts in", async () => {
    const tx = transaction();
    tx.run.findUnique.mockResolvedValue({ status: "cancelled", startedAt: new Date() });
    const input = {
      threadId: "thread-1",
      role: "bot" as const,
      blocks: [{ kind: "text" as const, text: "Stopped. This stayed queued without starting." }],
      runId: "run-1",
    };
    await expect(
      createThreadMessageInTransaction(tx as unknown as Prisma.TransactionClient, input),
    ).rejects.toBeInstanceOf(RunHistoryWriteError);
    await createThreadMessageInTransaction(tx as unknown as Prisma.TransactionClient, {
      ...input,
      allowCancelledRun: true,
    });
    expect(tx.message.create).toHaveBeenCalledOnce();
  });
});

describe("createThreadMessage", () => {
  it("reruns the whole transaction after a mid-write deadlock", async () => {
    const deadlock = Object.assign(new Error("write conflict or a deadlock"), { code: "P2034" });
    const tx = transaction();
    // The sequence already advanced when the insert deadlocks; Postgres rolls both back.
    tx.message.create.mockRejectedValueOnce(deadlock);
    const run = vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx));

    await expect(
      createThreadMessage({ $transaction: run } as unknown as PrismaClient, {
        threadId: "thread-1",
        role: "bot",
        blocks: [{ kind: "text", text: "Done" }],
      }),
    ).resolves.toEqual({ id: "message-1" });
    expect(run).toHaveBeenCalledTimes(2);
    expect(tx.thread.update).toHaveBeenCalledTimes(2);
    expect(tx.message.create).toHaveBeenCalledTimes(2);
  });

  it("does not retry other errors", async () => {
    const run = vi.fn().mockRejectedValue(new Error("unique constraint"));

    await expect(
      createThreadMessage({ $transaction: run } as unknown as PrismaClient, {
        threadId: "thread-1",
        role: "user",
        blocks: [{ kind: "text", text: "hi" }],
      }),
    ).rejects.toThrow("unique constraint");
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("loadCurrentRunImageMessages", () => {
  it("skips querying messages when a non-helper run has no source or steering ids", async () => {
    const steeringFindMany = vi.fn().mockResolvedValue([]);
    const messageFindMany = vi.fn();
    const prisma = {
      steeringMessage: { findMany: steeringFindMany },
      message: { findMany: messageFindMany },
    } as unknown as PrismaClient;

    await expect(
      loadCurrentRunImageMessages(prisma, {
        id: "run-1",
        threadId: "thread-1",
        botId: "bot-1",
        trigger: "routine",
        sourceMessageId: null,
      }),
    ).resolves.toEqual([]);
    expect(steeringFindMany).toHaveBeenCalledWith({
      where: { runId: "run-1", botId: "bot-1" },
      select: { messageId: true },
    });
    expect(messageFindMany).not.toHaveBeenCalled();
  });

  it("looks up deduplicated source and steering ids directly by id", async () => {
    const steeringFindMany = vi
      .fn()
      .mockResolvedValue([{ messageId: "m-1" }, { messageId: "m-2" }]);
    const rows = [{ id: "m-1", blocks: [{ kind: "image" }] }];
    const messageFindMany = vi.fn().mockResolvedValue(rows);
    const prisma = {
      steeringMessage: { findMany: steeringFindMany },
      message: { findMany: messageFindMany },
    } as unknown as PrismaClient;

    await expect(
      loadCurrentRunImageMessages(prisma, {
        id: "run-1",
        threadId: "thread-1",
        botId: "bot-1",
        trigger: "user",
        sourceMessageId: "m-1",
      }),
    ).resolves.toEqual(rows);
    expect(messageFindMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        threadId: "thread-1",
        role: "user",
        blocks: { array_contains: [{ kind: "image" }] },
        id: { in: ["m-1", "m-2"] },
      },
      select: { id: true, blocks: true },
      orderBy: { seq: "asc" },
    });
  });

  it("merges and orders id and runId lookups for helper runs without duplicates", async () => {
    const steeringFindMany = vi.fn().mockResolvedValue([{ messageId: "m-3" }]);
    const messageFindMany = vi
      .fn()
      .mockResolvedValueOnce([{ id: "m-3", seq: 3, blocks: [{ kind: "image", n: 3 }] }])
      .mockResolvedValueOnce([
        { id: "m-1", seq: 1, blocks: [{ kind: "image", n: 1 }] },
        { id: "m-3", seq: 3, blocks: [{ kind: "image", n: 3 }] },
      ]);
    const prisma = {
      steeringMessage: { findMany: steeringFindMany },
      message: { findMany: messageFindMany },
    } as unknown as PrismaClient;

    await expect(
      loadCurrentRunImageMessages(prisma, {
        id: "helper-run",
        threadId: "thread-1",
        botId: "bot-1",
        trigger: "helper",
        sourceMessageId: null,
      }),
    ).resolves.toEqual([
      { id: "m-1", blocks: [{ kind: "image", n: 1 }] },
      { id: "m-3", blocks: [{ kind: "image", n: 3 }] },
    ]);
    expect(messageFindMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ where: expect.objectContaining({ id: { in: ["m-3"] } }) }),
    );
    expect(messageFindMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ where: expect.objectContaining({ runId: "helper-run" }) }),
    );
  });
});

describe("loadRunSourceAttachmentMessages", () => {
  it("skips querying messages when neither source nor claimed steering rows exist", async () => {
    const steeringFindMany = vi.fn().mockResolvedValue([]);
    const messageFindMany = vi.fn();
    const prisma = {
      steeringMessage: { findMany: steeringFindMany },
      message: { findMany: messageFindMany },
    } as unknown as PrismaClient;

    await expect(
      loadRunSourceAttachmentMessages(prisma, {
        threadId: "thread-1",
        runId: "run-1",
        sourceMessageId: null,
      }),
    ).resolves.toEqual([]);
    expect(messageFindMany).not.toHaveBeenCalled();
  });
});

describe("loadRunHistoryMessages", () => {
  it("excludes siblings of every queued webhook in the turn while keeping summary coverage", async () => {
    const recent = [
      { id: "b2", seq: 4, clientNonce: "delivery-group:b1:0" },
      { id: "b1", seq: 3, clientNonce: "webhook:b" },
      { id: "a2", seq: 2, clientNonce: "delivery-group:a1:0" },
      { id: "a1", seq: 1, clientNonce: "webhook:a" },
    ];
    const steering = vi.fn().mockResolvedValue([{ message: recent[0] }, { message: recent[2] }]);
    const prisma = {
      message: { findMany: async () => recent },
      steeringMessage: { findMany: steering },
      $queryRaw: async () => [],
    } as unknown as PrismaClient;
    const {
      messages: history,
      firstSiblingSeq,
      inboundDelivery,
    } = await loadRunHistory(
      prisma,
      { id: "run", threadId: "thread", botId: "bot", userId: "owner" },
      10,
      undefined,
      undefined,
      { includeToolHistory: false, inboundSources: [{ runId: "source-run", messageId: "b2" }] },
    );
    expect(steering).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { runId: "source-run", botId: "bot", userId: "owner", originTrigger: "webhook" },
      }),
    );
    expect(firstSiblingSeq).toBe(1);
    expect(inboundDelivery).toEqual({ roots: ["b1", "a1"], sources: ["b2", "a2"] });
    expect(history.map((m) => m.seq)).toEqual([4, 3, 2, 1]);
    expect(history.filter((m) => !m.siblingDelivery).map((m) => m.id)).toEqual(["b2", "a2"]);
  });

  it("scopes a media helper to the parent delivery while replaying only private messages", async () => {
    const media = {
      id: "media",
      trigger: "media",
      sourceMessageId: null,
      threadId: "parent",
      spaceId: "space",
      userId: "owner",
      botId: "bot",
    };
    const query = vi
      .fn()
      .mockResolvedValueOnce([{ id: "launch", trigger: "webhook", sourceMessageId: "later" }])
      .mockResolvedValue([]);
    const prisma = {
      $queryRaw: query,
      steeringMessage: { findMany: async () => [] },
      message: {
        findMany: async ({ where }: { where: { threadId: string } }) =>
          where.threadId === "private" ? [{ id: "private-input", seq: 1 }] : [],
        findUnique: async ({ where }: { where: { threadId: string; id: string } }) =>
          where.threadId === "parent" && where.id === "later"
            ? { clientNonce: "delivery-group:first:0" }
            : null,
        findFirst: async ({ where }: { where: { threadId: string } }) =>
          where.threadId === "parent" ? { seq: 7 } : null,
      },
    } as unknown as PrismaClient;
    const history = await loadRunHistory(
      prisma,
      { ...media, id: "helper", threadId: "private" },
      10,
      undefined,
      undefined,
      {
        includeToolHistory: false,
        inboundSources: await inboundHistorySources(prisma, media),
        inboundThreadId: media.threadId,
      },
    );
    expect(history.inboundDelivery).toEqual({ roots: ["first"], sources: ["later"] });
    expect(query.mock.calls[1]).toContain("parent");
    expect(history.firstSiblingSeq).toBe(7);
    expect(history.messages.map((row) => row.id)).toEqual(["private-input"]);
  });

  it("uses the older sibling sequence and fails closed if the root is missing", async () => {
    const findFirst = vi
      .fn()
      .mockResolvedValueOnce({ id: "root", seq: 7 })
      .mockResolvedValueOnce(null);
    const prisma = {
      message: { findMany: async () => [], findFirst },
      steeringMessage: {
        findMany: async () => [{ message: { id: "group", clientNonce: "delivery-group:root:0" } }],
      },
    } as unknown as PrismaClient;
    const delayed = () =>
      loadRunHistory(
        prisma,
        { id: "run", threadId: "thread", botId: "bot", userId: "owner" },
        1,
        undefined,
        undefined,
        { includeToolHistory: false, inboundSources: [{ runId: "run", messageId: "group" }] },
      );
    expect((await delayed()).firstSiblingSeq).toBe(7);
    expect((await delayed()).firstSiblingSeq).toBe(-1);
  });

  it("keeps member input even when its caller-supplied key resembles a delivery group", async () => {
    const member = {
      id: "chat",
      seq: 3,
      role: "user",
      authorUserId: "member",
      clientNonce: "delivery-group:first:1",
      blocks: [{ kind: "text", text: "Member input" }],
    };
    const recent = [
      member,
      {
        id: "second",
        seq: 2,
        role: "user",
        authorUserId: null,
        clientNonce: "delivery-group:first:0",
      },
      { id: "first", seq: 1, role: "user", authorUserId: null, clientNonce: "webhook:event" },
    ];
    const prisma = {
      message: { findMany: async () => recent },
      steeringMessage: { findMany: async () => [] },
    } as unknown as PrismaClient;
    const history = await loadRunHistoryMessages(
      prisma,
      { id: "run", threadId: "thread", botId: "bot", userId: "owner" },
      10,
      undefined,
      undefined,
      { includeToolHistory: false, inboundSources: [{ runId: "run", messageId: "first" }] },
    );
    expect(history[0]).toMatchObject(member);
    expect(history[0]?.siblingDelivery).toBeFalsy();
    expect(history[1]?.siblingDelivery).toBe(true);
  });

  it.each(["first", "second", "third"])(
    "isolates %s from sibling delivery prompts",
    async (source) => {
      const recent = [
        { id: "third", seq: 4, clientNonce: "delivery-group:first:1" },
        { id: "second", seq: 3, clientNonce: "delivery-group:first:0" },
        { id: "first", seq: 2, clientNonce: "webhook:delivery" },
        { id: "older", seq: 1, clientNonce: "delivery-group:earlier:0" },
        { id: "chat", seq: 0, clientNonce: null },
      ];
      const prisma = {
        message: { findMany: async () => recent },
        steeringMessage: { findMany: async () => [] },
      } as unknown as PrismaClient;
      const history = await loadRunHistoryMessages(
        prisma,
        { id: "run", threadId: "thread", botId: "bot", userId: "owner" },
        10,
        undefined,
        undefined,
        { includeToolHistory: false, inboundSources: [{ runId: "run", messageId: source }] },
      );
      expect(history.map((message) => message.seq)).toEqual([4, 3, 2, 1, 0]);
      expect(
        history.filter((message) => !message.siblingDelivery).map((message) => message.id),
      ).toEqual([source, "older", "chat"]);
    },
  );

  it("omits toolHistory selection and skips run-owner lookup when includeToolHistory is false", async () => {
    const findMany = vi
      .fn()
      .mockResolvedValueOnce([
        {
          id: "m-2",
          threadId: "t-1",
          seq: 2,
          role: "bot",
          botId: "bot-1",
          runId: "run-prev",
          blocks: [],
          authorUserId: null,
          createdAt: new Date(0),
          replyToMessageId: null,
          replyQuote: null,
          replyTo: null,
          clientNonce: null,
          steeringMessages: [],
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "m-1",
          threadId: "t-1",
          seq: 1,
          role: "bot",
          botId: "bot-1",
          runId: "run-old",
          blocks: [],
          authorUserId: null,
          createdAt: new Date(0),
          replyToMessageId: null,
          replyQuote: null,
          replyTo: null,
          clientNonce: null,
          steeringMessages: [],
        },
      ]);
    const runFindMany = vi.fn();
    const queryRaw = vi
      .fn()
      .mockResolvedValueOnce([{ id: "m-2" }])
      .mockResolvedValueOnce([{ id: "m-1" }]);
    const prisma = {
      $queryRaw: queryRaw,
      message: { findMany },
      run: { findMany: runFindMany },
    } as unknown as PrismaClient;

    const loaded = await loadRunHistoryMessages(
      prisma,
      { id: "run-2", threadId: "t-1", botId: "bot-1", userId: "user-1" },
      10,
      undefined,
      { routineId: "routine-1", earlierResults: 1 },
      { includeToolHistory: false },
    );

    expect(findMany).toHaveBeenCalledTimes(2);
    for (const [args] of findMany.mock.calls) {
      expect(args.select).not.toHaveProperty("toolHistory");
    }
    expect(runFindMany).not.toHaveBeenCalled();
    expect(loaded.map((message) => [message.id, message.toolHistory])).toEqual([
      ["m-2", null],
      ["m-1", null],
    ]);
  });

  it("selects toolHistory and filters owners by default", async () => {
    const findMany = vi.fn().mockResolvedValue([
      {
        id: "m-1",
        threadId: "t-1",
        seq: 1,
        role: "bot",
        botId: "bot-1",
        runId: "run-other",
        blocks: [],
        toolHistory: '{"calls":[]}',
        authorUserId: null,
        createdAt: new Date(0),
        replyToMessageId: null,
        replyQuote: null,
        replyTo: null,
        clientNonce: null,
        steeringMessages: [],
      },
    ]);
    const runFindMany = vi.fn().mockResolvedValue([{ id: "run-other", userId: "user-2" }]);
    const prisma = {
      message: { findMany },
      run: { findMany: runFindMany },
    } as unknown as PrismaClient;

    const loaded = await loadRunHistoryMessages(
      prisma,
      { id: "run-2", threadId: "t-1", botId: "bot-1", userId: "user-1" },
      10,
    );

    expect(findMany.mock.calls[0]?.[0]?.select).toHaveProperty("toolHistory", true);
    expect(runFindMany).toHaveBeenCalledOnce();
    expect(loaded[0]?.toolHistory).toBeNull();
  });

  it("filters messages after afterSeq when provided", async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const prisma = {
      message: { findMany },
      run: { findMany: vi.fn() },
    } as unknown as PrismaClient;

    await loadRunHistoryMessages(
      prisma,
      { id: "run-2", threadId: "t-1", botId: "bot-1", userId: "user-1" },
      200,
      undefined,
      undefined,
      { afterSeq: 149, throughSeq: 200 },
    );

    expect(findMany.mock.calls[0]?.[0]?.where).toMatchObject({
      threadId: "t-1",
      seq: { gt: 149, lte: 200 },
    });
  });

  it("hydrates steering and run owners from the refs query and only fetches replyTo when present", async () => {
    const ring = {};
    const findMany = vi
      .fn()
      .mockResolvedValueOnce([
        {
          id: "m-2",
          threadId: "t-1",
          seq: 2,
          role: "user",
          botId: null,
          runId: null,
          blocks: [],
          authorUserId: "user-1",
          createdAt: new Date(0),
          replyToMessageId: null,
          replyQuote: null,
          replyQuotes: null,
          clientNonce: null,
          toolHistory: null,
        },
        {
          id: "m-1",
          threadId: "t-1",
          seq: 1,
          role: "bot",
          botId: "bot-1",
          runId: "run-other",
          blocks: [],
          authorUserId: null,
          createdAt: new Date(0),
          replyToMessageId: null,
          replyQuote: null,
          replyQuotes: null,
          clientNonce: null,
          toolHistory: '{"calls":[]}',
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "m-3",
          threadId: "t-1",
          seq: 3,
          role: "user",
          botId: null,
          runId: null,
          blocks: [],
          authorUserId: "user-1",
          createdAt: new Date(0),
          replyToMessageId: "m-1",
          replyQuote: "hi",
          replyQuotes: null,
          clientNonce: null,
          toolHistory: null,
        },
      ])
      .mockResolvedValueOnce([
        { id: "m-1", threadId: "t-1", role: "bot", botId: "bot-1", blocks: [] },
      ]);
    const runFindMany = vi.fn();
    const queryRaw = vi
      .fn()
      .mockResolvedValueOnce([
        {
          id: "m-2",
          ver: "2",
          replyVer: null,
          replyToMessageId: null,
          runId: null,
          runUserId: null,
          steeringId: "steer-1",
        },
        {
          id: "m-1",
          ver: "1",
          replyVer: null,
          replyToMessageId: null,
          runId: "run-other",
          runUserId: "user-2",
          steeringId: null,
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "m-3",
          ver: "3",
          replyVer: "1",
          replyToMessageId: "m-1",
          runId: null,
          runUserId: null,
          steeringId: null,
        },
      ]);
    const prisma = {
      $transaction: () => undefined,
      $contentEncryption: () => ({ ring }),
      $queryRaw: queryRaw,
      message: { findMany },
      run: { findMany: runFindMany },
    } as unknown as PrismaClient;

    const first = await loadRunHistoryMessages(
      prisma,
      { id: "run-2", threadId: "t-1", botId: "bot-1", userId: "user-1" },
      10,
    );

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0]?.[0]?.select).not.toHaveProperty("replyTo");
    expect(findMany.mock.calls[0]?.[0]?.select).not.toHaveProperty("steeringMessages");
    expect(runFindMany).not.toHaveBeenCalled();
    expect(first.map((m) => [m.id, m.steeringMessages, m.toolHistory, m.replyTo])).toEqual([
      ["m-2", [{ id: "steer-1" }], null, null],
      ["m-1", [], null, null],
    ]);

    const second = await loadRunHistoryMessages(
      prisma,
      { id: "run-3", threadId: "t-1", botId: "bot-1", userId: "user-1" },
      10,
    );

    expect(findMany).toHaveBeenCalledTimes(3);
    expect(findMany.mock.calls[2]?.[0]).toMatchObject({ where: { id: { in: ["m-1"] } } });
    expect(second[0]?.replyTo).toEqual({
      id: "m-1",
      threadId: "t-1",
      role: "bot",
      botId: "bot-1",
      blocks: [],
    });
  });
});
