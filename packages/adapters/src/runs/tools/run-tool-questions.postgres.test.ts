import { randomUUID } from "node:crypto";
import type { MessageBlock, ToolQuestion } from "@rakazo/contracts";
import { answerToolQuestion, createDb, createThreadEvents, runAsSystem } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { requestPassedOnByOwner } from "../../messaging/bot-messages.js";
import { InMemoryRealtimeFanout } from "../../notifications/realtime.js";
import type { RunContext } from "../assembly/run-context.js";
import { withRunLease } from "../assembly/run-messages.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import { toolAskFor } from "./run-tool-questions.js";

const postgres =
  process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL ? describe : describe.skip;

const QUESTION: ToolQuestion = {
  source: "Gateway",
  message: "Allow send_email to run?",
  fields: [{ name: "approve", label: "Approve", required: true, type: "boolean" }],
};

postgres("a tool's question in a running run (PostgreSQL)", () => {
  const { prisma, pool } = createDb(process.env.DATABASE_URL ?? "");
  const id = `tool-question-${randomUUID()}`;
  const spaceId = `${id}-space`;
  const userId = `${id}-user`;
  const organizationId = `${id}-org`;
  const fixture = <T>(fn: () => Promise<T>) => runAsSystem("test fixture", fn);
  // Two API instances: the one holding the call and the one the answer reaches. They share
  // only the database and the realtime fanout, as two processes do.
  const realtime = new InMemoryRealtimeFanout();
  let run: { id: string; spaceId: string; userId: string; threadId: string; botId: string };

  beforeAll(async () => {
    run = await fixture(async () => {
      await prisma.user.create({ data: { id: userId, name: "Asker", email: `${id}@rakazo.test` } });
      await prisma.organization.create({
        data: { id: organizationId, name: "Question tests", slug: id, createdAt: new Date() },
      });
      await prisma.space.create({ data: { id: spaceId, organizationId, name: "Question tests" } });
      const bot = await prisma.bot.create({
        data: {
          spaceId,
          userId,
          name: "Asker",
          color: "ink",
          thread: { create: { spaceId, userId } },
        },
        include: { thread: true },
      });
      const threadId = bot.thread!.id;
      const task = await prisma.task.create({
        data: { spaceId, userId, botId: bot.id, threadId, prompt: "Send it", status: "running" },
      });
      return prisma.run.create({
        data: {
          spaceId,
          userId,
          botId: bot.id,
          threadId,
          taskId: task.id,
          status: "running",
          trigger: "user",
          leaseOwner: "worker-1",
          leaseFence: 1,
        },
        select: { id: true, spaceId: true, userId: true, threadId: true, botId: true },
      });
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

  function runContext(
    source: { ownerStartedRun: boolean; messagingChannelRun: boolean; requestPassedOn?: boolean },
    signal = new AbortController().signal,
    own: { trigger?: string; runUserId?: string } = {},
  ) {
    const deps = withRunLease(
      // A slow safety-net re-read: only the realtime signal can wake the wait in time.
      {
        prisma,
        events: createThreadEvents(prisma, realtime, { catchUpMs: 600_000 }),
      } as unknown as ExecutorDeps,
      run.id,
      { owner: "worker-1", fence: 1 },
    );
    return {
      deps,
      run: { ...run, trigger: own.trigger ?? "user", userId: own.runUserId ?? run.userId },
      runId: run.id,
      bot: { id: run.botId, name: "Asker", userId },
      thread: { id: run.threadId, groupId: null },
      context: { spaceId, userId, runId: run.id, signal },
      source,
    } as unknown as RunContext;
  }

  // A run of the owner's other bot hands a request to this bot the way messageBot stores it:
  // the sender's own message with its run, and the received message pointing back at it.
  // `typed` adds the owner's own message in the sender's run (as the app's send route stores it
  // for a waiting run) before the hand-off, and a run that began with another bot's result.
  const handoffFrom = (senderTrigger: string, typed = false) =>
    fixture(async () => {
      const sender = await prisma.bot.create({
        data: {
          spaceId,
          userId,
          name: "Sender",
          color: "ink",
          thread: { create: { spaceId, userId } },
        },
        include: { thread: true },
      });
      const senderTask = await prisma.task.create({
        data: {
          spaceId,
          userId,
          botId: sender.id,
          threadId: sender.thread!.id,
          prompt: "Pass it on",
          status: "running",
        },
      });
      const began = typed
        ? await prisma.message.create({
            data: {
              threadId: sender.thread!.id,
              seq: 1,
              role: "user",
              blocks: [
                {
                  kind: "bot_message_received",
                  fromBotId: run.botId,
                  fromBotName: "Asker",
                  text: "done",
                  hop: 1,
                  intent: "result",
                },
              ],
            },
          })
        : null;
      const senderRun = await prisma.run.create({
        data: {
          spaceId,
          userId,
          botId: sender.id,
          threadId: sender.thread!.id,
          taskId: senderTask.id,
          status: "running",
          trigger: senderTrigger,
          sourceMessageId: began?.id,
        },
      });
      if (typed) {
        await prisma.message.create({
          data: {
            threadId: sender.thread!.id,
            seq: 2,
            role: "user",
            authorUserId: userId,
            runId: senderRun.id,
            clientNonce: randomUUID(),
            blocks: [{ kind: "text", text: "Also pass this on" }],
          },
        });
      }
      const outbound = await prisma.message.create({
        data: {
          threadId: sender.thread!.id,
          seq: 3,
          role: "bot",
          botId: sender.id,
          runId: senderRun.id,
          blocks: [
            { kind: "bot_message_sent", toBotId: run.botId, toBotName: "Asker", text: "go" },
          ],
        },
      });
      const inbound = await prisma.message.create({
        data: {
          threadId: run.threadId,
          seq: 1000 + Math.floor(Math.random() * 1_000_000),
          role: "user",
          blocks: [
            {
              kind: "bot_message_received",
              fromBotId: sender.id,
              fromBotName: "Sender",
              text: "go",
              hop: 1,
              returnToMessageId: outbound.id,
            },
          ],
        },
      });
      return { userId, trigger: "bot_message", sourceMessageId: inbound.id };
    });

  const pendingCard = () =>
    fixture(async () => {
      const message = await prisma.message.findFirst({
        where: { runId: run.id, role: "bot" },
        orderBy: { seq: "desc" },
      });
      const block = (message?.blocks as MessageBlock[] | undefined)?.[0];
      return block?.kind === "tool_question" && block.status === "pending" ? message : null;
    });

  const card = (messageId: string) =>
    fixture(async () => {
      const message = await prisma.message.findUniqueOrThrow({ where: { id: messageId } });
      return (message.blocks as MessageBlock[])[0];
    });

  it("waits in the call for an answer given through another instance", async () => {
    const ask = toolAskFor(runContext({ ownerStartedRun: true, messagingChannelRun: false }))!;
    const answer = runAsSystem("agent run tool call", () =>
      ask(QUESTION, new AbortController().signal),
    );
    const posted = await vi.waitFor(async () => {
      const message = await pendingCard();
      if (!message) throw new Error("no card yet");
      return message;
    });
    const otherInstance = createThreadEvents(prisma, realtime);
    const committed = await fixture(() =>
      answerToolQuestion(prisma, {
        spaceId,
        threadId: run.threadId,
        messageId: posted.id,
        userId,
        action: "accept",
        values: { approve: true },
      }),
    );
    await otherInstance.notify(committed!.threadId, committed!.seq);
    expect(await answer).toEqual({ action: "accept", values: { approve: true } });
    expect(await card(posted.id)).toMatchObject({ status: "accepted" });
    expect(await card(posted.id)).not.toHaveProperty("sealedValues");
  });

  it("closes the card as expired when the call stops waiting", async () => {
    const stop = new AbortController();
    const ask = toolAskFor(runContext({ ownerStartedRun: true, messagingChannelRun: false }))!;
    const answer = runAsSystem("agent run tool call", () => ask(QUESTION, stop.signal));
    const posted = await vi.waitFor(async () => {
      const message = await pendingCard();
      if (!message) throw new Error("no card yet");
      return message;
    });
    // The server withdrew the question, the run was stopped or the wait ran out.
    stop.abort();
    expect(await answer).toEqual({ action: "cancel" });
    expect(await card(posted.id)).toMatchObject({ status: "expired" });
  });

  it("has nobody to ask in runs the person did not start in the app", () => {
    expect(toolAskFor(runContext({ ownerStartedRun: false, messagingChannelRun: false }))).toBe(
      undefined,
    );
    expect(toolAskFor(runContext({ ownerStartedRun: true, messagingChannelRun: true }))).toBe(
      undefined,
    );
  });

  it("asks the person whose request another of their bots passed on", async () => {
    const handoff = await handoffFrom("user");
    const requestPassedOn = await fixture(() => requestPassedOnByOwner(prisma, handoff, userId));
    expect(requestPassedOn).toBe(true);
    const ask = toolAskFor(
      runContext(
        { ownerStartedRun: false, messagingChannelRun: false, requestPassedOn },
        undefined,
        {
          trigger: "bot_message",
        },
      ),
    )!;
    expect(ask).toBeTypeOf("function");
    const stop = new AbortController();
    const answer = runAsSystem("agent run tool call", () => ask(QUESTION, stop.signal));
    const posted = await vi.waitFor(async () => {
      const message = await pendingCard();
      if (!message) throw new Error("no card yet");
      return message;
    });
    const committed = await fixture(() =>
      answerToolQuestion(prisma, {
        spaceId,
        threadId: run.threadId,
        messageId: posted.id,
        userId,
        action: "accept",
        values: { approve: true },
      }),
    );
    await createThreadEvents(prisma, realtime).notify(committed!.threadId, committed!.seq);
    expect(await answer).toEqual({ action: "accept", values: { approve: true } });
  });

  it("asks when the owner typed into a waiting bot message run before it passed the request on", async () => {
    const handoff = await handoffFrom("bot_message", true);
    expect(await fixture(() => requestPassedOnByOwner(prisma, handoff, userId))).toBe(true);
  });

  it("has nobody to ask when the hand-off came from a routine run", async () => {
    const handoff = await handoffFrom("routine");
    expect(await fixture(() => requestPassedOnByOwner(prisma, handoff, userId))).toBe(false);
  });

  it("has nobody to ask in a bot message run of someone else's bot", () => {
    expect(
      toolAskFor(
        runContext({ ownerStartedRun: false, messagingChannelRun: false }, undefined, {
          trigger: "bot_message",
          runUserId: `${userId}-other`,
        }),
      ),
    ).toBe(undefined);
  });

  it("refuses an answer from anyone but the run's user", async () => {
    const stop = new AbortController();
    const ask = toolAskFor(
      runContext(
        { ownerStartedRun: false, messagingChannelRun: false, requestPassedOn: true },
        undefined,
        {
          trigger: "bot_message",
        },
      ),
    )!;
    const answer = runAsSystem("agent run tool call", () => ask(QUESTION, stop.signal));
    const posted = await vi.waitFor(async () => {
      const message = await pendingCard();
      if (!message) throw new Error("no card yet");
      return message;
    });
    await expect(
      fixture(() =>
        answerToolQuestion(prisma, {
          spaceId,
          threadId: run.threadId,
          messageId: posted.id,
          userId: `${userId}-other`,
          action: "accept",
          values: { approve: true },
        }),
      ),
    ).rejects.toThrow("no longer open");
    stop.abort();
    expect(await answer).toEqual({ action: "cancel" });
  });
});
