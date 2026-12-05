import { randomUUID } from "node:crypto";
import { createDb, createThreadEvents, runAsSystem } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InMemoryRealtimeFanout } from "../../notifications/realtime.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import { publishReaction, withRunLease } from "./run-messages.js";

const postgres =
  process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL ? describe : describe.skip;

postgres("a bot's reaction (PostgreSQL)", () => {
  const { prisma, pool } = createDb(process.env.DATABASE_URL ?? "");
  const id = `bot-reaction-${randomUUID()}`;
  const spaceId = `${id}-space`;
  const userId = `${id}-user`;
  const organizationId = `${id}-org`;
  const fixture = <T>(fn: () => Promise<T>) => runAsSystem("test fixture", fn);
  let bot: { id: string; threadId: string };

  beforeAll(async () => {
    bot = await fixture(async () => {
      await prisma.user.create({
        data: { id: userId, name: "Reactor", email: `${id}@rakazo.test` },
      });
      await prisma.organization.create({
        data: { id: organizationId, name: "Reaction tests", slug: id, createdAt: new Date() },
      });
      await prisma.space.create({ data: { id: spaceId, organizationId, name: "Reaction tests" } });
      const created = await prisma.bot.create({
        data: {
          spaceId,
          userId,
          name: "Reactor",
          color: "ink",
          thread: { create: { spaceId, userId } },
        },
        include: { thread: true },
      });
      return { id: created.id, threadId: created.thread!.id };
    });
  });

  afterAll(async () => {
    try {
      await fixture(async () => {
        await prisma.organization.deleteMany({ where: { id: organizationId } });
        await prisma.user.deleteMany({ where: { id: userId } });
      });
      await prisma.$disconnect();
    } finally {
      await pool.end();
    }
  });

  /** A running run started by a message, written with the next free sequence number. */
  async function runFrom(blocks: object[], replyToMessageId?: string) {
    return fixture(async () => {
      const thread = await prisma.thread.update({
        where: { id: bot.threadId },
        data: { nextMessageSeq: { increment: 1 } },
        select: { nextMessageSeq: true },
      });
      const source = await prisma.message.create({
        data: {
          threadId: bot.threadId,
          seq: thread.nextMessageSeq - 1,
          role: "user",
          authorUserId: userId,
          blocks,
          replyToMessageId,
        },
      });
      const task = await prisma.task.create({
        data: {
          spaceId,
          userId,
          botId: bot.id,
          threadId: bot.threadId,
          prompt: "hi",
          status: "running",
        },
      });
      const run = await prisma.run.create({
        data: {
          spaceId,
          userId,
          botId: bot.id,
          threadId: bot.threadId,
          taskId: task.id,
          status: "running",
          trigger: "user",
          sourceMessageId: source.id,
          leaseOwner: "worker-1",
          leaseFence: 1,
        },
        select: { id: true, spaceId: true, threadId: true, botId: true, sourceMessageId: true },
      });
      return { run, source };
    });
  }

  const depsFor = (runId: string) =>
    withRunLease(
      {
        prisma,
        events: createThreadEvents(prisma, new InMemoryRealtimeFanout(), { catchUpMs: 600_000 }),
      } as unknown as ExecutorDeps,
      runId,
      { owner: "worker-1", fence: 1 },
    );

  it("reacts beneath the person's message once, and a retry adds nothing", async () => {
    const { run, source } = await runFrom([{ kind: "text", text: "We shipped it" }]);
    const deps = depsFor(run.id);

    expect(await publishReaction(deps, run, "🎉")).toBeNull();
    expect(await publishReaction(deps, run, "🎉")).toBeNull();
    expect(await publishReaction(deps, run, "👍")).toBe("You already reacted to this message.");

    const reactions = await fixture(() =>
      prisma.message.findMany({
        where: { runId: run.id },
        select: { role: true, blocks: true, replyToMessageId: true },
      }),
    );
    expect(reactions).toEqual([
      { role: "bot", blocks: [{ kind: "text", text: "🎉" }], replyToMessageId: source.id },
    ]);
    const events = await fixture(() =>
      prisma.event.findMany({ where: { runId: run.id, type: "thread.message.created" } }),
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({ role: "bot", replyToMessageId: source.id });
  });

  it("does not react to a reaction", async () => {
    const { source: parent } = await runFrom([{ kind: "text", text: "Hello" }]);
    const { run } = await runFrom([{ kind: "text", text: "❤️" }], parent.id);

    expect(await publishReaction(depsFor(run.id), run, "❤️")).toBe(
      "Only a message the person wrote can get a reaction.",
    );
  });
});
