import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
import { asSystem, runAsSystem, runAsTenant } from "../database/row-security.js";
import { provisionMessagingIdentity } from "../messaging/messaging.js";
import { appendEventInTransaction } from "./events.js";
import { createThreadMessageInTransaction } from "./messages.js";
import { RewindDuringRunError, rewindThread } from "./thread-rewind.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE === "1" && databaseUrl ? describe : describe.skip;

describePostgres("clearing a chat from a message (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let system: PrismaClient;
  let close: () => Promise<void>;
  let provisioned = false;
  let userId: string;
  let spaceId: string;
  let botId: string;
  let threadId: string;
  const address = `+1555${Math.floor(Math.random() * 9_000_000 + 1_000_000)}`;

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    system = asSystem(prisma);
    close = async () => {
      try {
        await db.prisma.$disconnect();
      } finally {
        await db.pool.end();
      }
    };
    ({ userId, spaceId, botId, threadId } = await runAsSystem("test fixture", () =>
      provisionMessagingIdentity(prisma, { provider: "sendblue", address }),
    ));
    provisioned = true;
  });

  afterAll(async () => {
    try {
      if (prisma && provisioned) {
        await system.messagingIdentity.deleteMany({ where: { provider: "sendblue", address } });
        await system.organization.deleteMany({ where: { id: spaceId } });
        await system.user.deleteMany({ where: { id: userId } });
      }
    } finally {
      await close?.();
    }
  });

  beforeEach(async () => {
    await system.run.deleteMany({ where: { threadId } });
    await system.message.deleteMany({ where: { threadId } });
    await system.event.deleteMany({ where: { threadId } });
    await system.thread.update({
      where: { id: threadId },
      data: {
        nextMessageSeq: 0,
        historyCompactedUpToSeq: null,
        historyCompactionSummary: null,
        historyCompactionRetryAfterSeq: null,
      },
    });
  });

  /** Messages "0".."count-1", each with the event that announced it. */
  async function say(count: number): Promise<string[]> {
    const ids: string[] = [];
    for (let index = 0; index < count; index++) {
      const role = index % 2 === 0 ? "user" : "bot";
      const blocks = [{ kind: "text" as const, text: String(index) }];
      ids.push(
        await system.$transaction(async (tx) => {
          const message = await createThreadMessageInTransaction(tx, {
            threadId,
            role,
            blocks,
            ...(role === "bot" ? { botId } : { authorUserId: userId }),
          });
          await appendEventInTransaction(tx, {
            spaceId,
            threadId,
            botId,
            type: "thread.message.created",
            payload: { messageId: message.id, role, blocks },
          });
          return message.id;
        }),
      );
    }
    return ids;
  }

  const rewind = (messageId: string) =>
    runAsTenant({ spaceId, userId }, () =>
      rewindThread(prisma, { spaceId, threadId, botId, messageId }),
    );

  it("deletes the message and everything after it, and the next message takes its seq", async () => {
    const ids = await say(5);

    const { event } = await rewind(ids[2]!);

    const left = await system.message.findMany({
      where: { threadId },
      orderBy: { seq: "asc" },
      select: { id: true, seq: true },
    });
    expect(left).toEqual([
      { id: ids[0], seq: 0 },
      { id: ids[1], seq: 1 },
    ]);
    const events = await system.event.findMany({
      where: { threadId },
      orderBy: { seq: "asc" },
      select: { type: true, payload: true },
    });
    expect(events.map((row) => row.type)).toEqual([
      "thread.message.created",
      "thread.message.created",
      "thread.rewound",
    ]);
    expect(event).toMatchObject({ type: "thread.rewound", payload: { fromSeq: 2 } });
    const [next] = await say(1);
    expect(await system.message.findUnique({ where: { id: next }, select: { seq: true } })).toEqual(
      { seq: 2 },
    );
  });

  it("refuses while a reply is in progress and deletes nothing", async () => {
    const ids = await say(3);
    const task = await system.task.create({
      data: { spaceId, botId, threadId, userId, prompt: "working", status: "running" },
    });
    await system.run.create({
      data: {
        spaceId,
        botId,
        threadId,
        taskId: task.id,
        userId,
        status: "running",
        trigger: "user",
      },
    });

    await expect(rewind(ids[1]!)).rejects.toBeInstanceOf(RewindDuringRunError);
    expect(await system.message.count({ where: { threadId } })).toBe(3);
  });

  it("drops a summary that covered deleted messages and moves the generation", async () => {
    const ids = await say(6);
    const before = await system.thread.update({
      where: { id: threadId },
      data: { historyCompactedUpToSeq: 3, historyCompactionSummary: "0 to 3" },
      select: { historyCompactionGeneration: true },
    });

    const result = await rewind(ids[2]!);

    expect(result.historyCompactionGeneration).toBe(before.historyCompactionGeneration);
    expect(
      await system.thread.findUnique({
        where: { id: threadId },
        select: {
          nextMessageSeq: true,
          historyCompactedUpToSeq: true,
          historyCompactionSummary: true,
          historyCompactionGeneration: true,
        },
      }),
    ).toEqual({
      nextMessageSeq: 2,
      historyCompactedUpToSeq: null,
      historyCompactionSummary: null,
      historyCompactionGeneration: before.historyCompactionGeneration + 1,
    });
  });

  it("keeps a summary of messages before the cut", async () => {
    const ids = await say(6);
    await system.thread.update({
      where: { id: threadId },
      data: { historyCompactedUpToSeq: 1, historyCompactionSummary: "0 and 1" },
    });

    await rewind(ids[3]!);

    expect(
      await system.thread.findUnique({
        where: { id: threadId },
        select: { historyCompactedUpToSeq: true, historyCompactionSummary: true },
      }),
    ).toEqual({ historyCompactedUpToSeq: 1, historyCompactionSummary: "0 and 1" });
  });

  it("moves read state back to the last message left", async () => {
    const ids = await say(4);
    await system.threadRead.upsert({
      where: { threadId_userId: { threadId, userId } },
      create: { threadId, userId, spaceId, lastReadSeq: 3, unread: true },
      update: { lastReadSeq: 3, unread: true },
    });

    await rewind(ids[2]!);

    expect(
      await system.threadRead.findUnique({
        where: { threadId_userId: { threadId, userId } },
        select: { lastReadSeq: true, unread: true },
      }),
    ).toEqual({ lastReadSeq: 1, unread: false });
  });
});
