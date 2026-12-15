import type { MessageBlock } from "@rakazo/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureMemberThread } from "../bots/member-threads.js";
import type { PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
import { asSystem, runAsSystem, runAsTenant } from "../database/row-security.js";
import { provisionMessagingIdentity } from "../messaging/messaging.js";
import { clearThread } from "./events.js";
import { answerRunInput } from "./thread-ask.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE === "1" && databaseUrl ? describe : describe.skip;

describePostgres("peer approval notices (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let system: PrismaClient;
  let close: () => Promise<void>;
  let provisioned = false;
  let userId: string;
  let spaceId: string;
  let botId: string;
  let threadId: string;
  const address = `+1555${Math.floor(Math.random() * 9_000_000 + 1_000_000)}`;

  const nextSeq = async () => {
    const { nextMessageSeq } = await system.thread.update({
      where: { id: threadId },
      data: { nextMessageSeq: { increment: 1 } },
      select: { nextMessageSeq: true },
    });
    return nextMessageSeq - 1;
  };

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

  it("closes the requester's notice when the card is answered in the bot's own chat", async () => {
    const task = await system.task.create({
      data: { spaceId, botId, threadId, userId, prompt: "run the tests", status: "running" },
    });
    // The bot asked itself here: one bot keeps the fixture small, and the lookup is the same.
    const request = await system.message.create({
      data: {
        threadId,
        seq: await nextSeq(),
        role: "user",
        blocks: [
          {
            kind: "bot_message_received",
            fromBotId: botId,
            fromBotName: "Scout",
            text: "Run the tests",
          },
        ],
      },
    });
    const run = await system.run.create({
      data: {
        spaceId,
        botId,
        threadId,
        taskId: task.id,
        userId,
        status: "waiting_input",
        trigger: "bot_message",
        sourceMessageId: request.id,
      },
    });
    const attempt = await system.attempt.create({
      data: { runId: run.id, fence: 1, status: "waiting" },
    });
    const effect = await system.externalEffect.create({
      data: {
        spaceId,
        runId: run.id,
        kind: "user_computer_shell",
        idempotencyKey: `peer-notice-${run.id}`,
        status: "intended",
        request: { command: "npm test" },
      },
    });
    const actions = [
      { id: "allow", label: "Allow once" },
      { id: "deny", label: "Deny" },
    ];
    const askBlock: MessageBlock = {
      kind: "ask",
      text: "Run npm test",
      approvalEffectId: effect.id,
      status: "pending",
      actions,
    };
    const card = await system.message.create({
      data: {
        threadId,
        botId,
        runId: run.id,
        seq: await nextSeq(),
        role: "bot",
        blocks: [askBlock],
      },
    });
    const noticeBlock: MessageBlock = {
      kind: "bot_message_received",
      fromBotId: botId,
      fromBotName: "Scout",
      text: "Paused until the user responds in my chat: approve user_computer_shell",
      approval: {
        botId,
        runId: run.id,
        userId,
        messageId: card.id,
        title: "Run npm test",
        actions,
        status: "pending",
      },
    };
    const notice = await system.message.create({
      data: {
        threadId,
        seq: await nextSeq(),
        role: "user",
        clientNonce: `bot-message:waiting:${attempt.id}`,
        blocks: [noticeBlock],
      },
    });

    const answered = await runAsTenant({ spaceId, userId }, () =>
      answerRunInput(prisma, {
        spaceId,
        threadId,
        runId: run.id,
        messageId: card.id,
        answeredByUserId: userId,
        answer: "deny",
      }),
    );
    expect(answered).toBe(true);
    const stored = await system.message.findUniqueOrThrow({ where: { id: notice.id } });
    expect((stored.blocks as MessageBlock[])[0]).toMatchObject({
      approval: { status: "answered", answer: "deny" },
    });
    const updated = await system.event.findFirst({
      where: { threadId, type: "thread.message.updated" },
      orderBy: { seq: "desc" },
    });
    expect(updated?.payload).toMatchObject({ messageId: notice.id });
  });
  it("closes a stale notice the first time someone answers it after the run ended", async () => {
    const task = await system.task.create({
      data: { spaceId, botId, threadId, userId, prompt: "run the tests", status: "running" },
    });
    // The bot asked itself here: one bot keeps the fixture small, and the lookup is the same.
    const request = await system.message.create({
      data: {
        threadId,
        seq: await nextSeq(),
        role: "user",
        blocks: [
          {
            kind: "bot_message_received",
            fromBotId: botId,
            fromBotName: "Scout",
            text: "Run the tests",
          },
        ],
      },
    });
    const run = await system.run.create({
      data: {
        spaceId,
        botId,
        threadId,
        taskId: task.id,
        userId,
        status: "completed",
        trigger: "bot_message",
        sourceMessageId: request.id,
      },
    });
    const attempt = await system.attempt.create({
      data: { runId: run.id, fence: 1, status: "waiting" },
    });
    const effect = await system.externalEffect.create({
      data: {
        spaceId,
        runId: run.id,
        kind: "user_computer_shell",
        idempotencyKey: `peer-notice-stale-${run.id}`,
        status: "intended",
        request: { command: "npm test" },
      },
    });
    const actions = [
      { id: "allow", label: "Allow once" },
      { id: "deny", label: "Deny" },
    ];
    const askBlock: MessageBlock = {
      kind: "ask",
      text: "Run npm test",
      approvalEffectId: effect.id,
      status: "pending",
      actions,
    };
    const card = await system.message.create({
      data: {
        threadId,
        botId,
        runId: run.id,
        seq: await nextSeq(),
        role: "bot",
        blocks: [askBlock],
      },
    });
    const noticeBlock: MessageBlock = {
      kind: "bot_message_received",
      fromBotId: botId,
      fromBotName: "Scout",
      text: "Paused until the user responds in my chat: approve user_computer_shell",
      approval: {
        botId,
        runId: run.id,
        userId,
        messageId: card.id,
        title: "Run npm test",
        actions,
        status: "pending",
      },
    };
    const notice = await system.message.create({
      data: {
        threadId,
        seq: await nextSeq(),
        role: "user",
        clientNonce: `bot-message:waiting:${attempt.id}`,
        blocks: [noticeBlock],
      },
    });

    const answered = await runAsTenant({ spaceId, userId }, () =>
      answerRunInput(prisma, {
        spaceId,
        threadId,
        runId: run.id,
        messageId: card.id,
        answeredByUserId: userId,
        answer: "deny",
      }),
    );
    expect(answered).toBe(false);
    const stored = await system.message.findUniqueOrThrow({ where: { id: notice.id } });
    expect((stored.blocks as MessageBlock[])[0]).toMatchObject({
      approval: { status: "answered", expired: true },
    });
    const updated = await system.event.findFirst({
      where: { threadId, type: "thread.message.updated" },
      orderBy: { seq: "desc" },
    });
    expect(updated?.payload).toMatchObject({ messageId: notice.id });
  });

  it("leaves a live notice pending on a non-owner or invalid answer, and copies the recorded decision on a duplicate", async () => {
    const task = await system.task.create({
      data: { spaceId, botId, threadId, userId, prompt: "run the tests", status: "running" },
    });
    const request = await system.message.create({
      data: {
        threadId,
        seq: await nextSeq(),
        role: "user",
        blocks: [
          { kind: "bot_message_received", fromBotId: botId, fromBotName: "Scout", text: "Run" },
        ],
      },
    });
    const run = await system.run.create({
      data: {
        spaceId,
        botId,
        threadId,
        taskId: task.id,
        userId,
        status: "waiting_input",
        trigger: "bot_message",
        sourceMessageId: request.id,
      },
    });
    const attempt = await system.attempt.create({
      data: { runId: run.id, fence: 1, status: "waiting" },
    });
    const effect = await system.externalEffect.create({
      data: {
        spaceId,
        runId: run.id,
        kind: "user_computer_shell",
        idempotencyKey: `peer-notice-live-${run.id}`,
        status: "intended",
        request: { command: "npm test" },
      },
    });
    const actions = [
      { id: "allow", label: "Allow once" },
      { id: "deny", label: "Deny" },
    ];
    const card = await system.message.create({
      data: {
        threadId,
        botId,
        runId: run.id,
        seq: await nextSeq(),
        role: "bot",
        blocks: [
          {
            kind: "ask",
            text: "Run npm test",
            approvalEffectId: effect.id,
            status: "pending",
            actions,
          },
        ],
      },
    });
    const notice = await system.message.create({
      data: {
        threadId,
        seq: await nextSeq(),
        role: "user",
        clientNonce: `bot-message:waiting:${attempt.id}`,
        blocks: [
          {
            kind: "bot_message_received",
            fromBotId: botId,
            fromBotName: "Scout",
            text: "Paused",
            approval: {
              botId,
              runId: run.id,
              userId,
              messageId: card.id,
              title: "Run npm test",
              actions,
              status: "pending",
            },
          },
        ],
      },
    });

    // Non-owner rejected answer leaves the notice pending.
    await expect(
      runAsTenant({ spaceId, userId }, () =>
        answerRunInput(prisma, {
          spaceId,
          threadId,
          runId: run.id,
          messageId: card.id,
          answeredByUserId: "other-member",
          answer: "deny",
        }),
      ),
    ).resolves.toBe(false);
    // Owner submitting an invalid action also leaves the live notice pending.
    await expect(
      runAsTenant({ spaceId, userId }, () =>
        answerRunInput(prisma, {
          spaceId,
          threadId,
          runId: run.id,
          messageId: card.id,
          answeredByUserId: userId,
          answer: "not-a-valid-action",
        }),
      ),
    ).resolves.toBe(false);
    const stillPending = await system.message.findUniqueOrThrow({ where: { id: notice.id } });
    expect((stillPending.blocks as MessageBlock[])[0]).toMatchObject({
      approval: { status: "pending" },
    });

    // Simulate a winning commit already recorded on the card before a duplicate settles the notice.
    await system.run.update({ where: { id: run.id }, data: { status: "queued" } });
    await system.message.update({
      where: { id: card.id },
      data: {
        blocks: [
          {
            kind: "ask",
            text: "Run npm test",
            approvalEffectId: effect.id,
            status: "answered",
            answer: "allow",
            actions,
          },
        ],
      },
    });
    await expect(
      runAsTenant({ spaceId, userId }, () =>
        answerRunInput(prisma, {
          spaceId,
          threadId,
          runId: run.id,
          messageId: card.id,
          answeredByUserId: userId,
          answer: "allow",
        }),
      ),
    ).resolves.toBe(false);
    const reconciled = await system.message.findUniqueOrThrow({ where: { id: notice.id } });
    const reconciledBlock = (reconciled.blocks as MessageBlock[])[0];
    expect(reconciledBlock).toMatchObject({ approval: { status: "answered", answer: "allow" } });
    expect(
      reconciledBlock?.kind === "bot_message_received" ? reconciledBlock.approval?.expired : true,
    ).toBeUndefined();
  });

  it("settles private-bot notices in the requester's member thread and closes notices when clearing a helper chat", async () => {
    const requesterBot = await system.bot.create({
      data: { spaceId, userId, name: "Private Lead", color: "ink", conversationMode: "private" },
    });
    const helperBot = await system.bot.create({
      data: {
        spaceId,
        userId,
        name: "Private Helper",
        color: "orange",
        conversationMode: "private",
      },
    });
    const requesterThreadId = await ensureMemberThread(system, {
      spaceId,
      userId,
      botId: requesterBot.id,
    });
    const helperThreadId = await ensureMemberThread(system, {
      spaceId,
      userId,
      botId: helperBot.id,
    });
    const nextIn = async (id: string) => {
      const { nextMessageSeq } = await system.thread.update({
        where: { id },
        data: { nextMessageSeq: { increment: 1 } },
        select: { nextMessageSeq: true },
      });
      return nextMessageSeq - 1;
    };
    const actions = [
      { id: "allow", label: "Allow once" },
      { id: "deny", label: "Deny" },
    ];
    const setupPeerRun = async (key: string) => {
      const task = await system.task.create({
        data: {
          spaceId,
          botId: helperBot.id,
          threadId: helperThreadId,
          userId,
          prompt: key,
          status: "running",
        },
      });
      const request = await system.message.create({
        data: {
          threadId: helperThreadId,
          seq: await nextIn(helperThreadId),
          role: "user",
          blocks: [
            {
              kind: "bot_message_received",
              fromBotId: requesterBot.id,
              fromBotName: "Private Lead",
              text: key,
            },
          ],
        },
      });
      const run = await system.run.create({
        data: {
          spaceId,
          botId: helperBot.id,
          threadId: helperThreadId,
          taskId: task.id,
          userId,
          status: "waiting_input",
          trigger: "bot_message",
          sourceMessageId: request.id,
        },
      });
      const attempt = await system.attempt.create({
        data: { runId: run.id, fence: 1, status: "waiting" },
      });
      const effect = await system.externalEffect.create({
        data: {
          spaceId,
          runId: run.id,
          kind: "user_computer_shell",
          idempotencyKey: `peer-private-${key}-${run.id}`,
          status: "intended",
          request: { command: "npm test" },
        },
      });
      const card = await system.message.create({
        data: {
          threadId: helperThreadId,
          botId: helperBot.id,
          runId: run.id,
          seq: await nextIn(helperThreadId),
          role: "bot",
          blocks: [
            {
              kind: "ask",
              text: "Run npm test",
              approvalEffectId: effect.id,
              status: "pending",
              actions,
            },
          ],
        },
      });
      const notice = await system.message.create({
        data: {
          threadId: requesterThreadId,
          seq: await nextIn(requesterThreadId),
          role: "user",
          clientNonce: `bot-message:waiting:${attempt.id}`,
          blocks: [
            {
              kind: "bot_message_received",
              fromBotId: helperBot.id,
              fromBotName: "Private Helper",
              text: "Paused",
              approval: {
                botId: helperBot.id,
                runId: run.id,
                userId,
                messageId: card.id,
                title: "Run npm test",
                actions,
                status: "pending",
              },
            },
          ],
        },
      });
      return { run, card, notice };
    };

    const first = await setupPeerRun("answer-private");
    await expect(
      runAsTenant({ spaceId, userId }, () =>
        answerRunInput(prisma, {
          spaceId,
          threadId: helperThreadId,
          runId: first.run.id,
          messageId: first.card.id,
          answeredByUserId: userId,
          answer: "deny",
        }),
      ),
    ).resolves.toBe(true);
    const settled = await system.message.findUniqueOrThrow({ where: { id: first.notice.id } });
    expect((settled.blocks as MessageBlock[])[0]).toMatchObject({
      approval: { status: "answered", answer: "deny" },
    });
    const settledEvent = await system.event.findFirst({
      where: { threadId: requesterThreadId, type: "thread.message.updated" },
      orderBy: { seq: "desc" },
    });
    expect(settledEvent).toMatchObject({
      botId: requesterBot.id,
      payload: { messageId: first.notice.id },
    });

    const second = await setupPeerRun("clear-helper");
    await runAsTenant({ spaceId, userId }, () =>
      clearThread(prisma, {
        spaceId,
        threadId: helperThreadId,
        botId: helperBot.id,
        memberUserId: userId,
      }),
    );
    const clearedNotice = await system.message.findUniqueOrThrow({
      where: { id: second.notice.id },
    });
    const clearedBlock = (clearedNotice.blocks as MessageBlock[])[0];
    expect(clearedBlock).toMatchObject({ approval: { status: "answered" } });
    expect(
      clearedBlock?.kind === "bot_message_received" ? clearedBlock.approval?.answer : "unexpected",
    ).toBeUndefined();
    expect(
      clearedBlock?.kind === "bot_message_received" ? clearedBlock.approval?.expired : true,
    ).toBeUndefined();
  });
});
