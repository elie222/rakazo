import type { MessageBlock } from "@rakazo/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
import { asSystem, runAsSystem, runAsTenant } from "../database/row-security.js";
import { provisionMessagingIdentity } from "../messaging/messaging.js";
import { sendUserMessage } from "./events.js";
import { storedMessageBlocks } from "./message-blocks.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("a typed reply in a chat app answers its question (PostgreSQL)", () => {
  const provider = "telegram";
  // A prefix no other test file uses, so parallel files never share this account.
  const address = `61842${String(Date.now()).slice(-7)}`;
  let prisma: PrismaClient;
  let system: PrismaClient;
  let close: () => Promise<void>;
  let userId = "";
  let spaceId = "";
  let botId = "";
  let threadId = "";
  let sent = 0;

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    system = asSystem(prisma);
    close = async () => {
      await db.prisma.$disconnect();
      await db.pool.end();
    };
    ({ userId, spaceId, botId, threadId } = await runAsSystem("test fixture", () =>
      provisionMessagingIdentity(prisma, { provider, address }),
    ));
  });

  beforeEach(async () => {
    await system.run.updateMany({
      where: { threadId, status: { in: ["queued", "leased", "running", "waiting_input"] } },
      data: { status: "cancelled" },
    });
  });

  afterAll(async () => {
    if (prisma && userId) {
      await system.messagingIdentity.deleteMany({ where: { provider, address } });
      if (spaceId) await system.organization.deleteMany({ where: { id: spaceId } });
      await system.user.deleteMany({ where: { id: userId } });
    }
    await close?.();
  });

  const OPTIONS = [
    { id: "choice-luigi", label: "Luigi's" },
    { id: "choice-noodle", label: "Noodle Bar" },
    { id: "choice-sushi", label: "Sushi Place" },
    { id: "choice-taco", label: "Taco Stand" },
  ];

  /** A messaging run paused on a question with four options, as pauseRunForInput leaves it. */
  async function waitingQuestion() {
    const task = await system.task.create({
      data: { spaceId, botId, threadId, userId, prompt: "book a table", status: "running" },
    });
    const run = await system.run.create({
      data: {
        spaceId,
        botId,
        threadId,
        taskId: task.id,
        userId,
        status: "waiting_input",
        trigger: "messaging",
      },
    });
    const { nextMessageSeq } = await system.thread.update({
      where: { id: threadId },
      data: { nextMessageSeq: { increment: 1 } },
      select: { nextMessageSeq: true },
    });
    const block: MessageBlock = {
      kind: "ask",
      text: "Which one should I book?",
      status: "pending",
      actions: OPTIONS,
    };
    const message = await system.message.create({
      data: {
        threadId,
        botId,
        runId: run.id,
        seq: nextMessageSeq - 1,
        role: "bot",
        blocks: [block],
      },
    });
    return { runId: run.id, messageId: message.id };
  }

  function send(blocks: MessageBlock[]) {
    sent += 1;
    const text = blocks.find((block) => block.kind === "text")?.text ?? "";
    return runAsTenant({ spaceId, userId }, () =>
      sendUserMessage(prisma, {
        spaceId,
        threadId,
        botId,
        userId,
        authorUserId: userId,
        blocks,
        prompt: text,
        trigger: "messaging",
        clientNonce: `chat-app-answer-${address}-${sent}`,
      }),
    );
  }

  const typed = (text: string): MessageBlock[] => [{ kind: "text", text }];

  async function state(question: { runId: string; messageId: string }) {
    const run = await system.run.findUniqueOrThrow({ where: { id: question.runId } });
    const message = await system.message.findUniqueOrThrow({ where: { id: question.messageId } });
    const [ask] = storedMessageBlocks(message);
    return { status: run.status, ask };
  }

  async function resumedPrompt(runId: string) {
    const run = await system.run.findUniqueOrThrow({
      where: { id: runId },
      include: { task: true },
    });
    return run.task?.prompt ?? "";
  }

  it("answers with the option at the typed position and starts no other run", async () => {
    const question = await waitingQuestion();
    const result = await send(typed("3"));

    expect(result.runId).toBe(question.runId);
    expect(await system.run.count({ where: { sourceMessageId: result.messageId } })).toBe(0);
    const after = await state(question);
    expect(after.status).toBe("queued");
    expect(after.ask).toMatchObject({ kind: "ask", status: "answered" });
    expect(await resumedPrompt(question.runId)).toContain(
      "Selected choice choice-sushi: Sushi Place",
    );
    const reply = await system.message.findUniqueOrThrow({ where: { id: result.messageId } });
    expect(reply.runId).toBe(question.runId);
  });

  it("answers with the option's label in any case", async () => {
    const question = await waitingQuestion();
    const result = await send(typed("luigi's"));

    expect(result.runId).toBe(question.runId);
    expect((await state(question)).status).toBe("queued");
    expect(await resumedPrompt(question.runId)).toContain("Selected choice choice-luigi: Luigi's");
  });

  it.each([
    ["a number that is not an option", "12"],
    ["other text", "what about tomorrow?"],
  ])("keeps Rakazo's free-text path for %s", async (_case, text) => {
    const question = await waitingQuestion();
    const result = await send(typed(text));

    expect(result.runId).not.toBe(question.runId);
    expect(await system.run.count({ where: { sourceMessageId: result.messageId } })).toBe(1);
    const after = await state(question);
    expect(after.status).toBe("waiting_input");
    expect(after.ask).toMatchObject({ kind: "ask", status: "pending" });
  });

  it("passes a number to the bot as plain text when no question waits", async () => {
    const result = await send(typed("3"));

    const started = await system.run.findFirstOrThrow({
      where: { sourceMessageId: result.messageId },
      include: { task: true },
    });
    expect(result.runId).toBe(started.id);
    expect(started.task?.prompt).toBe("3");
  });

  it("never answers from a group message", async () => {
    const question = await waitingQuestion();
    const group: MessageBlock[] = [
      ...typed("1"),
      {
        kind: "channel_message",
        provider,
        channelId: `chat-app-answer-channel-${address}`,
        fromAddress: address,
        fromLabel: "Owner",
        text: "1",
        hop: 0,
      } as MessageBlock,
    ];
    const result = await send(group);

    expect(result.runId).not.toBe(question.runId);
    expect((await state(question)).status).toBe("waiting_input");
  });
});
