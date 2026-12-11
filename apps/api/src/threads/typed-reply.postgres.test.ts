import { randomUUID } from "node:crypto";
import { returnHelperOutcome } from "@rakazo/adapters";
import type { Actor, MessageBlock, OutgoingDraft } from "@rakazo/contracts";
import { outgoingDraftAnswer } from "@rakazo/contracts";
import { BACKGROUND_HELPER_TRIGGER, ClientError, TASK_REPLY_STEERING_ORIGIN } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  answerRunInput,
  asSystem,
  claimSteering,
  createDb,
  createPendingSteeringRun,
  createThreadMessage,
  finalizeRun,
  loadRunHistoryMessages,
  loadRunTurnCheckpoint,
  provisionMessagingIdentity,
  RUN_TURN_CHECKPOINT_KIND,
  readHistory,
  runAsSystem,
  runAsTenant,
  SpaceDeletionInProgressError,
  storedMessageBlocks,
} from "@rakazo/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { sendAsUser } from "./thread-send.js";
import type { ThreadTarget } from "./thread-target.js";
import { sendThreadMessage } from "./thread-target.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(databaseUrl);

describe.skipIf(!enabled)("typed replies to waiting cards (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let system: PrismaClient;
  let close: () => Promise<void>;
  let actor: Actor;
  let botId: string;
  let threadId: string;
  let peerBotId: string;
  let peerThreadId: string;
  let groupTarget: Extract<ThreadTarget, { kind: "group" }>;
  const enqueue = vi.fn().mockResolvedValue(undefined);
  const notify = vi.fn().mockResolvedValue(undefined);
  const question: MessageBlock = {
    kind: "ask",
    text: "Which city?",
    status: "pending",
    actions: [
      { id: "choice-1", label: "Berlin" },
      { id: "choice-2", label: "Paris" },
    ],
  };

  beforeAll(() => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    system = asSystem(prisma);
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
  });
  beforeEach(async () => {
    vi.clearAllMocks();
    const identity = await runAsSystem("test fixture", () =>
      provisionMessagingIdentity(prisma, {
        provider: "test",
        address: `typed-reply-${randomUUID()}`,
      }),
    );
    ({ botId, threadId } = identity);
    actor = { spaceId: identity.spaceId, userId: identity.userId } as Actor;
    const peer = await system.bot.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        name: "Beta",
        color: "primary",
        thread: { create: { spaceId: actor.spaceId, userId: actor.userId } },
      },
      include: { thread: true },
    });
    peerBotId = peer.id;
    peerThreadId = peer.thread!.id;
    const group = await system.chatGroup.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        name: "Group",
        members: { create: [{ botId }, { botId: peerBotId }] },
        thread: { create: { spaceId: actor.spaceId, userId: actor.userId } },
      },
      include: { thread: true },
    });
    groupTarget = {
      kind: "group",
      groupId: group.id,
      threadId: group.thread!.id,
      groupName: group.name,
      members: [],
      memberBotIds: [botId, peerBotId],
    };
  });
  afterEach(async () => {
    if (!actor) return;
    await system.messagingIdentity.deleteMany({ where: { userId: actor.userId } });
    await system.organization.deleteMany({ where: { id: actor.spaceId } });
    await system.user.deleteMany({ where: { id: actor.userId } });
  });
  afterAll(async () => {
    await close?.();
  });

  const privateTarget = () =>
    ({ kind: "bot", botId, threadId, bot: { computer: null } }) as ThreadTarget;
  function send(target: ThreadTarget, text = "Paris", clientNonce: string = randomUUID()) {
    return runAsTenant(actor, () =>
      sendThreadMessage(
        { prisma, sandbox: {} as never, events: { notify } as never, jobs: { enqueue } as never },
        actor,
        target,
        { text, mentions: target.kind === "group" ? [botId] : [], clientNonce },
      ),
    );
  }
  it.each(["bot", "group"] as const)(
    "refuses a %s chat message in a Space that is being deleted",
    async (kind) => {
      await system.space.update({
        where: { id: actor.spaceId },
        data: {
          deletingAt: new Date(),
          deletionClaimId: `organization-deletion:${actor.spaceId}:x`,
        },
      });
      await expect(send(kind === "bot" ? privateTarget() : groupTarget)).rejects.toBeInstanceOf(
        SpaceDeletionInProgressError,
      );
      await expect(system.run.count({ where: { spaceId: actor.spaceId } })).resolves.toBe(0);
    },
  );

  it("serializes simultaneous text sends into one run and steering", async () => {
    const [first, second] = await Promise.all([
      send(privateTarget(), "First simultaneous message", "parallel-send-first"),
      send(privateTarget(), "Second simultaneous message", "parallel-send-second"),
    ]);
    expect(first.runId).toBe(second.runId);
    const runs = await system.run.findMany({ where: { threadId, trigger: "user" } });
    expect(runs).toHaveLength(1);
    expect(await system.steeringMessage.count({ where: { runId: first.runId } })).toBe(1);
    expect(await system.message.count({ where: { threadId, role: "user" } })).toBe(2);
  });

  async function waitingCard(
    card: MessageBlock = question,
    targetThreadId = threadId,
    targetBotId = botId,
    trigger = "user",
    ownerId = actor.userId,
  ) {
    const task = await system.task.create({
      data: {
        spaceId: actor.spaceId,
        userId: ownerId,
        botId: targetBotId,
        threadId: targetThreadId,
        prompt: "Choose a city",
        status: "waiting_input",
      },
    });
    const run = await system.run.create({
      data: {
        spaceId: actor.spaceId,
        userId: ownerId,
        botId: targetBotId,
        threadId: targetThreadId,
        taskId: task.id,
        status: "waiting_input",
        trigger,
        checkpoint: JSON.stringify({ pending: true }),
      },
    });
    const attempt = await system.attempt.create({
      data: { runId: run.id, fence: 1, status: "waiting_input" },
    });
    const message = await createThreadMessage(system, {
      threadId: targetThreadId,
      botId: targetBotId,
      runId: run.id,
      role: "bot",
      blocks: [card],
    });
    return { run, task, message, attempt };
  }
  async function expectPending(fixture: Awaited<ReturnType<typeof waitingCard>>) {
    expect(await system.run.findUniqueOrThrow({ where: { id: fixture.run.id } })).toMatchObject({
      status: "waiting_input",
      completedAt: null,
    });
    expect(
      await system.message.findUniqueOrThrow({ where: { id: fixture.message.id } }),
    ).toMatchObject({ blocks: fixture.message.blocks });
  }

  it.each(["created", "user"])(
    "only replays a saved question when continuing the same turn (%s)",
    async (trigger) => {
      const { run } = await waitingCard(question, threadId, botId, trigger);
      const transcript = JSON.stringify({
        version: 1,
        provider: "fake",
        model: "test-model",
        systemPrompt: "",
        pendingToolCallId: "ask-1",
        messages: [
          { role: "user", content: "Ask which city to visit.", timestamp: 0 },
          {
            role: "assistant",
            content: [
              {
                type: "toolCall",
                name: "ask_user",
                id: "ask-1",
                arguments: { question: "Which city?", options: ["Berlin", "Paris"] },
              },
            ],
            stopReason: "toolUse",
            timestamp: 1,
          },
        ],
      });
      await system.externalEffect.create({
        data: {
          runId: run.id,
          spaceId: actor.spaceId,
          kind: RUN_TURN_CHECKPOINT_KIND,
          status: RUN_TURN_CHECKPOINT_KIND,
          idempotencyKey: JSON.stringify([RUN_TURN_CHECKPOINT_KIND, run.id]),
          request: {},
          result: transcript,
        },
      });
      expect((await send(privateTarget(), "Paris")).runId).toBe(run.id);
      expect(await loadRunTurnCheckpoint(system, run)).toBe(
        trigger === "created" ? undefined : transcript,
      );
    },
  );

  it("uses the owner's first composer reply as the resumed intro's source", async () => {
    const intro = await waitingCard(question, threadId, botId, "created");
    const nonce = randomUUID();
    const reply = await send(privateTarget(), "Look up the other bot's chat", nonce);
    expect(reply.runId).toBe(intro.run.id);
    const source = await system.message.findFirstOrThrow({
      where: { threadId, seq: reply.seq },
    });
    expect(
      await system.run.findUniqueOrThrow({
        where: { id: intro.run.id },
        include: { sourceMessage: true },
      }),
    ).toMatchObject({
      status: "queued",
      trigger: "user",
      sourceMessage: { id: source.id, threadId, role: "user", authorUserId: actor.userId },
    });

    expect(await send(privateTarget(), "Look up the other bot's chat", nonce)).toMatchObject({
      runId: intro.run.id,
      seq: reply.seq,
    });
    expect(await system.message.count({ where: { threadId, role: "user" } })).toBe(1);
  });

  it.each(["bot", "group"] as const)(
    "retires questions that are no longer latest in a %s send and starts one normal run",
    async (kind) => {
      const target = kind === "bot" ? privateTarget() : groupTarget;
      const old = await waitingCard(question, target.threadId);
      // An unrelated newer message used to prevent composer answers from finding the old ask.
      await createThreadMessage(system, {
        threadId: target.threadId,
        role: "bot",
        botId,
        blocks: [{ kind: "text", text: "Another update" }],
      });
      const latest = await waitingCard(
        { kind: "ask", text: "Any preference?", status: "pending" },
        target.threadId,
      );
      const peer = await waitingCard(question, target.threadId, peerBotId);
      const otherThread = await waitingCard(question, peerThreadId);
      const nonce = randomUUID();
      const result = await send(target, "Paris", nonce);
      expect(result.runIds).toEqual([result.runId]);
      expect([old.run.id, latest.run.id]).not.toContain(result.runId);
      expect(await system.run.findUniqueOrThrow({ where: { id: result.runId! } })).toMatchObject({
        status: "queued",
        trigger: "user",
      });
      for (const fixture of [old, latest]) {
        expect(await system.run.findUniqueOrThrow({ where: { id: fixture.run.id } })).toMatchObject(
          { status: "cancelled", error: null, completedAt: expect.any(Date), checkpoint: null },
        );
        expect(
          await system.task.findUniqueOrThrow({ where: { id: fixture.task.id } }),
        ).toMatchObject({ status: "cancelled" });
        expect(
          await system.attempt.findUniqueOrThrow({ where: { id: fixture.attempt.id } }),
        ).toMatchObject({ status: "cancelled", finishedAt: expect.any(Date) });
        const updated = await system.message.findUniqueOrThrow({
          where: { id: fixture.message.id },
        });
        expect(updated.blocks).toEqual([
          expect.objectContaining({ status: "answered", answer: "Paris" }),
        ]);
        const events = await system.event.findMany({
          where: { runId: fixture.run.id },
          orderBy: { seq: "asc" },
        });
        expect(events.map((event) => event.type)).toEqual([
          "thread.message.updated",
          "run.cancelled",
        ]);
        expect(
          await runAsTenant(actor, () =>
            answerRunInput(prisma, {
              spaceId: actor.spaceId,
              threadId: target.threadId,
              runId: fixture.run.id,
              messageId: fixture.message.id,
              answeredByUserId: actor.userId,
              answer: "choice-1",
            }),
          ),
        ).toBe(false);
      }
      await expectPending(peer);
      await expectPending(otherThread);
      const count = await system.event.count({ where: { threadId: target.threadId } });
      expect(await send(target, "Paris", nonce)).toMatchObject({
        runId: result.runId,
        runIds: result.runIds,
      });
      expect(await system.event.count({ where: { threadId: target.threadId } })).toBe(count);
      expect(enqueue.mock.calls.every(([job]) => job.payload.runId === result.runId)).toBe(true);
    },
  );

  it.each(["bot", "group"] as const)(
    "resumes the latest question in a %s send while retiring an older stranded question",
    async (kind) => {
      const target = kind === "bot" ? privateTarget() : groupTarget;
      const old = await waitingCard(question, target.threadId);
      const peer = await waitingCard(question, target.threadId, peerBotId);
      const latest = await waitingCard(question, target.threadId);
      const result = await send(target);
      expect(result).toMatchObject({ runId: latest.run.id, runIds: [latest.run.id] });
      expect(await system.run.findUniqueOrThrow({ where: { id: latest.run.id } })).toMatchObject({
        status: "queued",
        completedAt: null,
      });
      expect(
        await system.message.findFirstOrThrow({
          where: { threadId: target.threadId, seq: result.seq },
        }),
      ).toMatchObject({
        runId: latest.run.id,
      });
      expect(
        await system.message.findUniqueOrThrow({ where: { id: latest.message.id } }),
      ).toMatchObject({
        blocks: [expect.objectContaining({ status: "answered", answer: "choice-2" })],
      });
      expect(await system.run.findUniqueOrThrow({ where: { id: old.run.id } })).toMatchObject({
        status: "cancelled",
      });
      expect(
        await system.message.findUniqueOrThrow({ where: { id: old.message.id } }),
      ).toMatchObject({
        blocks: [expect.objectContaining({ status: "answered", answer: "Paris" })],
      });
      const events = await system.event.findMany({
        where: { runId: latest.run.id },
        orderBy: { seq: "asc" },
      });
      expect(events.map((event) => event.type)).toEqual([
        "thread.message.updated",
        "thread.message.created",
      ]);
      expect(events.at(-1)?.payload).toMatchObject({ runIds: [latest.run.id] });
      expect(notify).toHaveBeenCalledWith(target.threadId, events.at(-1)?.seq);
      expect(enqueue).toHaveBeenCalledWith(
        expect.objectContaining({ name: "run.continue", payload: { runId: latest.run.id } }),
      );
      await expectPending(peer);
    },
  );

  it("associates a confirmed group reply with a secondary waiting recipient", async () => {
    // Member order creates the first recipient's new run before the waiting peer.
    const waiting = await waitingCard(question, groupTarget.threadId, peerBotId);
    const artifact = await system.artifact.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        groupId: groupTarget.groupId,
        name: "reply.png",
        mimeType: "image/png",
        size: 4,
        hash: "fixture",
        storageKey: "fixture",
      },
    });
    const result = await runAsTenant(actor, () =>
      sendThreadMessage(
        { prisma, sandbox: {} as never, events: { notify } as never, jobs: { enqueue } as never },
        actor,
        groupTarget,
        {
          text: "Paris",
          mentions: [botId, peerBotId],
          artifactIds: [artifact.id],
          imageHandling: "confirm",
          clientNonce: randomUUID(),
        },
      ),
    );
    expect(result.runIds).toContain(waiting.run.id);
    expect(result.runId).not.toBe(waiting.run.id);
    const message = await system.message.findFirstOrThrow({
      where: { threadId: groupTarget.threadId, seq: result.seq },
    });
    expect(message.runId).toBe(result.runId);
    expect(await system.steeringMessage.findMany({ where: { messageId: message.id } })).toEqual([
      expect.objectContaining({ botId: peerBotId, runId: waiting.run.id }),
    ]);
    const guarded = await system.message.findMany({
      where: {
        threadId: groupTarget.threadId,
        role: "user",
        steeringMessages: { some: { runId: waiting.run.id, botId: peerBotId } },
        blocks: { array_contains: [{ kind: "image" }] },
      },
      select: { id: true, blocks: true },
    });
    expect(guarded).toEqual([
      {
        id: message.id,
        blocks: expect.arrayContaining([
          expect.objectContaining({ kind: "image", imageHandling: "confirm" }),
        ]),
      },
    ]);
    expect(await system.run.findUniqueOrThrow({ where: { id: waiting.run.id } })).toMatchObject({
      status: "queued",
    });
  });

  /** A card answered on the card itself, so typed text cannot answer it. */
  const clickOnlyCard = (kind: "approval" | "secret"): MessageBlock => ({
    kind: "ask",
    text: "Input needed",
    status: "pending",
    ...(kind === "approval"
      ? {
          approvalEffectId: "synthetic-effect",
          actions: [
            { id: "allow", label: "Allow once" },
            { id: "deny", label: "Deny" },
          ],
        }
      : { input: "secret" }),
  });
  const sendPlainToGroup = (text: string) =>
    runAsTenant(actor, () =>
      sendThreadMessage(
        { prisma, sandbox: {} as never, events: { notify } as never, jobs: { enqueue } as never },
        actor,
        groupTarget,
        { text, mentions: [], clientNonce: randomUUID() },
      ),
    );

  it.each(["approval", "secret"] as const)(
    "sends a plain group answer to the sender's older question, not to a newer %s card",
    async (kind) => {
      const mine = await waitingCard(question, groupTarget.threadId, botId);
      const card = await waitingCard(clickOnlyCard(kind), groupTarget.threadId, peerBotId);
      await system.run.update({
        where: { id: card.run.id },
        data: { updatedAt: new Date(mine.run.updatedAt.getTime() + 1_000) },
      });
      const result = await sendPlainToGroup("Paris");
      // Typed text cannot answer the newer card, so only the question's member takes the message.
      // As after any newer message, the text answers the card and starts that member's run.
      const runs = await system.run.findMany({
        where: { id: { in: result.runIds } },
        select: { botId: true, userId: true },
      });
      expect(runs).toEqual([{ botId, userId: actor.userId }]);
      expect(
        await system.message.findUniqueOrThrow({ where: { id: mine.message.id } }),
      ).toMatchObject({
        blocks: [expect.objectContaining({ kind: "ask", status: "answered", answer: "Paris" })],
      });
      await expectPending(card);
      expect(
        await system.run.count({ where: { threadId: groupTarget.threadId, botId: peerBotId } }),
      ).toBe(1);
    },
  );

  it.each(["approval", "secret"] as const)(
    "lets a plain group message reach every member past the sender's %s card",
    async (kind) => {
      const card = await waitingCard(clickOnlyCard(kind), groupTarget.threadId, peerBotId);
      const result = await sendPlainToGroup("Status, everyone?");
      // No question can take the text, so the message is an ordinary one each member may skip.
      const byBotId = (a: { botId: string }, b: { botId: string }) =>
        a.botId.localeCompare(b.botId);
      const started = await system.run.findMany({
        where: { id: { in: result.runIds } },
        select: { botId: true, status: true, groupReplyOptional: true },
      });
      expect(started.sort(byBotId)).toEqual(
        [
          { botId, status: "queued", groupReplyOptional: true },
          { botId: peerBotId, status: "queued", groupReplyOptional: true },
        ].sort(byBotId),
      );
      await expectPending(card);
      expect(
        await system.run.count({ where: { threadId: groupTarget.threadId, botId: peerBotId } }),
      ).toBe(2);
    },
  );

  it("sends a plain group answer to the question waiting on the sender, not a newer one", async () => {
    const mine = await waitingCard(question, groupTarget.threadId, botId);
    const theirs = await waitingCard(
      question,
      groupTarget.threadId,
      peerBotId,
      "user",
      `typed-reply-other-${randomUUID()}`,
    );
    await system.run.update({
      where: { id: theirs.run.id },
      data: { updatedAt: new Date(mine.run.updatedAt.getTime() + 1_000) },
    });
    const result = await sendPlainToGroup("Paris");
    // Only the sender's question takes the answer, resuming it as the matching choice; the newer
    // question waits on someone else.
    expect(result.runIds).toEqual([mine.run.id]);
    const runs = await system.run.findMany({
      where: { id: { in: result.runIds } },
      select: { botId: true, userId: true },
    });
    expect(runs).toEqual([{ botId, userId: actor.userId }]);
    const card = await system.message.findUniqueOrThrow({ where: { id: mine.message.id } });
    expect(card.blocks).toEqual([
      expect.objectContaining({ kind: "ask", status: "answered", answer: "choice-2" }),
    ]);
    expect(await system.run.findUniqueOrThrow({ where: { id: theirs.run.id } })).toMatchObject({
      status: "waiting_input",
    });
    expect(
      await system.run.count({ where: { threadId: groupTarget.threadId, botId: peerBotId } }),
    ).toBe(1);
  });

  it("lets a plain group message reach every member when the only question waits on another member", async () => {
    const theirs = await waitingCard(
      question,
      groupTarget.threadId,
      peerBotId,
      "user",
      `typed-reply-other-${randomUUID()}`,
    );
    const result = await sendPlainToGroup("Status, everyone?");
    // No question waits on the sender, so the message is an ordinary one each member may skip.
    const byBotId = (a: { botId: string }, b: { botId: string }) => a.botId.localeCompare(b.botId);
    const started = await system.run.findMany({
      where: { id: { in: result.runIds } },
      select: { botId: true, status: true, groupReplyOptional: true },
    });
    expect(started.sort(byBotId)).toEqual(
      [
        { botId, status: "queued", groupReplyOptional: true },
        { botId: peerBotId, status: "queued", groupReplyOptional: true },
      ].sort(byBotId),
    );
    await expectPending(theirs);
    expect(
      await system.run.count({ where: { threadId: groupTarget.threadId, botId: peerBotId } }),
    ).toBe(2);
  });

  it("answers the sender's question while a chatty member holds the newest messages", async () => {
    const mine = await waitingCard(question, groupTarget.threadId, botId);
    const card = await waitingCard(clickOnlyCard("approval"), groupTarget.threadId, peerBotId);
    // More of the chatty member's own bot messages than any shared page could hold, all newer
    // than the sender's question: a lookup bounded by one shared take would crowd that question
    // out of the batch and let the newer approval card capture the message.
    const latest = await system.message.findFirstOrThrow({
      where: { threadId: groupTarget.threadId },
      orderBy: { seq: "desc" },
      select: { seq: true },
    });
    await system.message.createMany({
      data: Array.from({ length: 110 }, (_, index) => ({
        threadId: groupTarget.threadId,
        seq: latest.seq + 1 + index,
        role: "bot",
        botId: peerBotId,
        runId: card.run.id,
        blocks: [{ kind: "text", text: `Chatter ${index}` }],
      })),
    });
    // The rows went in past the thread's own counter, so the next send hands out a free seq.
    await system.thread.update({
      where: { id: groupTarget.threadId },
      data: { nextMessageSeq: latest.seq + 111 },
    });
    await system.run.update({
      where: { id: card.run.id },
      data: { updatedAt: new Date(mine.run.updatedAt.getTime() + 1_000) },
    });
    const result = await sendPlainToGroup("Paris");
    // The question takes the answer although the chatty run owns every newer message.
    const runs = await system.run.findMany({
      where: { id: { in: result.runIds } },
      select: { botId: true, userId: true },
    });
    expect(runs).toEqual([{ botId, userId: actor.userId }]);
    expect(
      await system.message.findUniqueOrThrow({ where: { id: mine.message.id } }),
    ).toMatchObject({
      blocks: [expect.objectContaining({ kind: "ask", status: "answered", answer: "Paris" })],
    });
    await expectPending(card);
    expect(
      await system.run.count({ where: { threadId: groupTarget.threadId, botId: peerBotId } }),
    ).toBe(1);
  });

  it("answers the sender's question even after its own run posts again far later", async () => {
    const mine = await waitingCard(question, groupTarget.threadId, botId);
    const latest = await system.message.findFirstOrThrow({
      where: { threadId: groupTarget.threadId },
      orderBy: { seq: "desc" },
      select: { seq: true },
    });
    await system.message.createMany({
      data: Array.from({ length: 55 }, (_, index) => ({
        threadId: groupTarget.threadId,
        seq: latest.seq + 1 + index,
        role: "bot",
        botId: peerBotId,
        blocks: [{ kind: "text", text: `Chatter ${index}` }],
      })),
    });
    await system.thread.update({
      where: { id: groupTarget.threadId },
      data: { nextMessageSeq: latest.seq + 56 },
    });
    // A background post of the waiting run itself lands more than 50 seq numbers after its
    // question: a scan window counted in seq numbers would drop that question from the run.
    await system.message.createMany({
      data: [
        {
          threadId: groupTarget.threadId,
          seq: latest.seq + 56,
          role: "bot",
          botId,
          runId: mine.run.id,
          blocks: [{ kind: "text", text: "Saved the video" }],
        },
      ],
    });
    await system.thread.update({
      where: { id: groupTarget.threadId },
      data: { nextMessageSeq: latest.seq + 57 },
    });
    const result = await sendPlainToGroup("Paris");
    const runs = await system.run.findMany({
      where: { id: { in: result.runIds } },
      select: { botId: true, userId: true },
    });
    expect(runs).toEqual([{ botId, userId: actor.userId }]);
    expect(
      await system.message.findUniqueOrThrow({ where: { id: mine.message.id } }),
    ).toMatchObject({
      blocks: [expect.objectContaining({ kind: "ask", status: "answered", answer: "Paris" })],
    });
    expect(
      await system.run.count({ where: { threadId: groupTarget.threadId, botId: peerBotId } }),
    ).toBe(0);
  });

  it("ignores an older question that a newer approval card on the same run hides", async () => {
    const theirs = await waitingCard(question, groupTarget.threadId, peerBotId);
    // The same waiting run asks for approval afterwards, so its newest pending card is click-only.
    await createThreadMessage(system, {
      threadId: groupTarget.threadId,
      botId: peerBotId,
      runId: theirs.run.id,
      role: "bot",
      blocks: [clickOnlyCard("approval")],
    });
    const mine = await waitingCard(question, groupTarget.threadId, botId);
    await system.run.update({
      where: { id: theirs.run.id },
      data: { updatedAt: new Date(mine.run.updatedAt.getTime() + 1_000) },
    });
    const result = await sendPlainToGroup("Paris");
    // Beta's newest pending card decides for its run, so only the sender's question answers.
    const runs = await system.run.findMany({
      where: { id: { in: result.runIds } },
      select: { botId: true, userId: true },
    });
    expect(runs).toEqual([{ botId, userId: actor.userId }]);
    // The question is still the newest message, so the reply answers it as a choice.
    expect(
      await system.message.findUniqueOrThrow({ where: { id: mine.message.id } }),
    ).toMatchObject({
      blocks: [expect.objectContaining({ kind: "ask", status: "answered", answer: "choice-2" })],
    });
    await expectPending(theirs);
    expect(
      await system.run.count({ where: { threadId: groupTarget.threadId, botId: peerBotId } }),
    ).toBe(1);
  });

  function privateImage() {
    return system.artifact.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        botId,
        name: "reply.png",
        mimeType: "image/png",
        size: 4,
        hash: "fixture",
        storageKey: "fixture",
      },
    });
  }
  function sendConfirmedImage(artifactId: string, text: string) {
    return runAsTenant(actor, () =>
      sendThreadMessage(
        { prisma, sandbox: {} as never, events: { notify } as never, jobs: { enqueue } as never },
        actor,
        privateTarget(),
        { text, artifactIds: [artifactId], imageHandling: "confirm", clientNonce: randomUUID() },
      ),
    );
  }

  it("associates a confirmed private reply with the waiting routine it answers", async () => {
    const waiting = await waitingCard(question, threadId, botId, "routine");
    const artifact = await privateImage();
    const result = await sendConfirmedImage(artifact.id, "Paris");
    expect(result.runId).toBe(waiting.run.id);
    const message = await system.message.findFirstOrThrow({
      where: { threadId, seq: result.seq },
    });
    expect(message.runId).toBe(waiting.run.id);
    // A routine turn reads no thread history, so only this row delivers the image.
    expect(await system.steeringMessage.findMany({ where: { messageId: message.id } })).toEqual([
      expect.objectContaining({ botId, runId: waiting.run.id, claimedAt: null }),
    ]);
    expect(await system.run.findUniqueOrThrow({ where: { id: waiting.run.id } })).toMatchObject({
      status: "queued",
    });
  });

  it.each(["bot", "group"] as const)(
    "binds a file reply to the waiting routine it answers in a %s thread",
    async (kind) => {
      const target = kind === "bot" ? privateTarget() : groupTarget;
      const answeringBotId = kind === "bot" ? botId : peerBotId;
      const waiting = await waitingCard(question, target.threadId, answeringBotId, "routine");
      const artifact = await system.artifact.create({
        data: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          ...(kind === "bot" ? { botId } : { groupId: groupTarget.groupId }),
          name: "reply.png",
          mimeType: "image/png",
          size: 4,
          hash: "fixture",
          storageKey: "fixture",
        },
      });
      const result = await runAsTenant(actor, () =>
        sendThreadMessage(
          { prisma, sandbox: {} as never, events: { notify } as never, jobs: { enqueue } as never },
          actor,
          target,
          {
            text: "Paris",
            artifactIds: [artifact.id],
            imageHandling: "file",
            mentions: kind === "group" ? [botId, peerBotId] : [],
            clientNonce: randomUUID(),
          },
        ),
      );
      expect(result.runIds).toContain(waiting.run.id);
      const message = await system.message.findFirstOrThrow({
        where: { threadId: target.threadId, seq: result.seq },
      });
      expect(message.blocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "file", artifactId: artifact.id }),
        ]),
      );
      // A routine reads no thread history, so only this row delivers the attachment.
      expect(await system.steeringMessage.findMany({ where: { messageId: message.id } })).toEqual([
        expect.objectContaining({ botId: answeringBotId, runId: waiting.run.id }),
      ]);
    },
  );

  it("adds no steering row for a text-only answer to a waiting routine", async () => {
    const waiting = await waitingCard(question, threadId, botId, "routine");
    const result = await send(privateTarget());
    expect(result.runId).toBe(waiting.run.id);
    const message = await system.message.findFirstOrThrow({ where: { threadId, seq: result.seq } });
    expect(await system.steeringMessage.count({ where: { messageId: message.id } })).toBe(0);
  });

  it("leaves a confirmed image sent during a background routine to its continuation", async () => {
    const task = await system.task.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        botId,
        threadId,
        prompt: "Routine work",
        status: "running",
      },
    });
    const routine = await system.run.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        botId,
        threadId,
        taskId: task.id,
        status: "running",
        trigger: "routine",
      },
    });
    const artifact = await privateImage();
    const result = await sendConfirmedImage(artifact.id, "Look at this");
    const message = await system.message.findFirstOrThrow({
      where: { threadId, seq: result.seq },
    });
    // The routine only links the message for display; it never receives pending steering.
    expect(message.runId).toBe(routine.id);
    expect(await system.steeringMessage.findMany({ where: { messageId: message.id } })).toEqual([
      expect.objectContaining({ botId, runId: null }),
    ]);
    await system.run.update({ where: { id: routine.id }, data: { status: "completed" } });
    const continuationId = await system.$transaction((tx) =>
      createPendingSteeringRun(tx, { spaceId: actor.spaceId, threadId, botId }),
    );
    expect(continuationId).toBeTruthy();
    expect(await system.run.findUniqueOrThrow({ where: { id: continuationId! } })).toMatchObject({
      sourceMessageId: message.id,
    });
    expect(await system.steeringMessage.findMany({ where: { messageId: message.id } })).toEqual([
      expect.objectContaining({ botId, runId: continuationId }),
    ]);
  });

  it("still resumes the same run when an option is tapped", async () => {
    const fixture = await waitingCard();
    expect(
      await runAsTenant(actor, () =>
        answerRunInput(prisma, {
          spaceId: actor.spaceId,
          threadId,
          runId: fixture.run.id,
          messageId: fixture.message.id,
          answeredByUserId: actor.userId,
          answer: "choice-2",
        }),
      ),
    ).toBe(true);
    expect(await system.run.findUniqueOrThrow({ where: { id: fixture.run.id } })).toMatchObject({
      status: "queued",
      checkpoint: null,
    });
    expect(
      await system.message.findUniqueOrThrow({ where: { id: fixture.message.id } }),
    ).toMatchObject({
      blocks: [expect.objectContaining({ status: "answered", answer: "choice-2" })],
    });
    expect(await system.task.findUniqueOrThrow({ where: { id: fixture.task.id } })).toMatchObject({
      prompt: "Selected choice choice-2: Paris",
    });
  });

  it.each(["send", "discard"] as const)(
    "settles a draft once when the owner chooses %s",
    async (action) => {
      const outgoingDraft: OutgoingDraft = {
        source: "Mail",
        keys: { to: "to", subject: "subject", body: "body" },
        values: { kind: "email", to: "sam@example.test", subject: "Handoff", body: "Before edits" },
      };
      const effectId = randomUUID();
      const fixture = await waitingCard({
        kind: "ask",
        text: "Mail",
        status: "pending",
        approvalEffectId: effectId,
        outgoingDraft,
        actions: [
          { id: "allow", label: "Send" },
          { id: "deny", label: "Discard" },
        ],
      });
      const originalRequest = { to: "sam@example.test", subject: "Handoff", body: "Before edits" };
      await system.externalEffect.create({
        data: {
          id: effectId,
          spaceId: actor.spaceId,
          runId: fixture.run.id,
          idempotencyKey: effectId,
          kind: "send_email",
          status: "intended",
          request: originalRequest,
        },
      });
      const answer = (value: string) =>
        runAsTenant(actor, () =>
          answerRunInput(prisma, {
            spaceId: actor.spaceId,
            threadId,
            runId: fixture.run.id,
            messageId: fixture.message.id,
            answeredByUserId: actor.userId,
            answer: value,
          }),
        );

      await expect(answer("allow")).resolves.toBe(false);
      const edited = {
        kind: "email",
        ...originalRequest,
        to: "taylor@example.test",
        body: "After edits",
      } as const;
      const submission = action === "send" ? outgoingDraftAnswer(edited) : "deny";
      await expect(answer(submission)).resolves.toBe(true);
      await expect(answer(submission)).resolves.toBe(false);
      await expect(
        system.externalEffect.findUniqueOrThrow({ where: { id: effectId } }),
      ).resolves.toMatchObject({
        status: action === "send" ? "approved" : "denied",
        request:
          action === "send"
            ? { to: edited.to, subject: edited.subject, body: edited.body }
            : originalRequest,
      });
      await expect(
        system.run.findUniqueOrThrow({ where: { id: fixture.run.id } }),
      ).resolves.toMatchObject({
        status: "queued",
      });
    },
  );

  it.each(["secret", "login", "approval"] as const)(
    "leaves a %s card and its run pending",
    async (kind) => {
      const card: MessageBlock = {
        kind: "ask",
        text: "Input needed",
        status: "pending",
        ...(kind === "approval"
          ? {
              approvalEffectId: "synthetic-effect",
              actions: [
                { id: "allow", label: "Allow once" },
                { id: "deny", label: "Deny" },
              ],
            }
          : { input: "secret" as const }),
        ...(kind === "login"
          ? {
              credential: {
                name: "site_login",
                origin: "https://login.example.test",
                auth: { type: "login" as const },
              },
            }
          : {}),
      };
      const fixture = await waitingCard(card);
      const result = await send(privateTarget());
      expect(result.runId).not.toBe(fixture.run.id);
      await expectPending(fixture);
      expect(await system.event.count({ where: { runId: fixture.run.id } })).toBe(0);
    },
  );

  it("retires a question while steering live work for the same bot", async () => {
    const fixture = await waitingCard();
    await createThreadMessage(system, {
      threadId,
      botId,
      role: "bot",
      blocks: [{ kind: "text", text: "Current update" }],
    });
    const liveTask = await system.task.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        botId,
        threadId,
        prompt: "Current work",
        status: "running",
      },
    });
    const liveRun = await system.run.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        botId,
        threadId,
        taskId: liveTask.id,
        status: "running",
        trigger: "user",
      },
    });
    const result = await send(privateTarget());
    expect(result.runId).toBe(liveRun.id);
    expect(await system.run.findUniqueOrThrow({ where: { id: liveRun.id } })).toMatchObject({
      status: "running",
    });
    expect(await system.run.findUniqueOrThrow({ where: { id: fixture.run.id } })).toMatchObject({
      status: "cancelled",
    });
    expect(await system.steeringMessage.count({ where: { runId: liveRun.id } })).toBe(1);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("saves a typed stop only together with its cancel, so a retry finishes it", async () => {
    const task = await system.task.create({
      data: {
        spaceId: actor.spaceId,
        botId,
        threadId,
        userId: actor.userId,
        prompt: "work",
        status: "queued",
      },
    });
    const run = await system.run.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        botId,
        threadId,
        taskId: task.id,
        status: "running",
        trigger: "user",
      },
    });
    const failing = prisma.$extends({
      query: {
        run: {
          updateManyAndReturn() {
            throw new Error("synthetic stop failure");
          },
        },
      },
    });
    const send = (db: PrismaClient) =>
      runAsTenant(actor, () =>
        sendThreadMessage(
          {
            prisma: db,
            sandbox: {} as never,
            events: { notify } as never,
            jobs: { enqueue } as never,
          },
          actor,
          privateTarget(),
          { text: "stop", clientNonce: "typed-stop" },
        ),
      );
    await expect(send(failing as PrismaClient)).rejects.toThrow("synthetic stop failure");
    expect(await system.run.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
      status: "running",
    });
    expect(await system.message.count({ where: { threadId, role: "user" } })).toBe(0);
    expect(await system.steeringMessage.count({ where: { botId } })).toBe(0);

    await send(prisma);
    expect(await system.run.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
      status: "cancelled",
    });
    expect(await system.message.count({ where: { threadId, role: "user" } })).toBe(1);
  });

  it("tears down a typed stop's computer work and wakes the chat, as Stop does", async () => {
    const task = await system.task.create({
      data: {
        spaceId: actor.spaceId,
        botId,
        threadId,
        userId: actor.userId,
        prompt: "work",
        status: "queued",
      },
    });
    const run = await system.run.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        botId,
        threadId,
        taskId: task.id,
        status: "running",
        trigger: "user",
      },
    });
    const computer = await system.computer.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        scopeKey: `typed-stop-${run.id}`,
        homeKey: `typed-stop-${run.id}`,
        kind: "fake",
        state: "running",
        providerRef: `ref-${run.id}`,
      },
    });
    const lease = await system.computerExecutionLease.create({
      data: {
        computerId: computer.id,
        botId,
        runId: run.id,
        fence: 5,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const sandbox = {
      execute: vi.fn(async function* () {
        yield { type: "exit", code: 0 };
      }),
      releaseScreen: vi.fn().mockResolvedValue(undefined),
    };
    await runAsTenant(actor, () =>
      sendThreadMessage(
        {
          prisma,
          sandbox: sandbox as never,
          events: { notify } as never,
          jobs: { enqueue } as never,
        },
        actor,
        privateTarget(),
        { text: "stop" },
      ),
    );
    expect(sandbox.execute).toHaveBeenCalledWith(
      expect.objectContaining({ providerRef: `ref-${run.id}` }),
      expect.objectContaining({
        argv: expect.arrayContaining(["rakazo-cancel-run-work", computer.id, run.id]),
      }),
      expect.objectContaining({ cancelRunWork: true, runId: run.id }),
    );
    expect(sandbox.releaseScreen).toHaveBeenCalledWith(
      expect.objectContaining({ providerRef: `ref-${run.id}` }),
      expect.objectContaining({ runId: run.id, screenLeaseId: `${run.id}:5` }),
    );
    expect(
      (
        await system.computerExecutionLease.findUniqueOrThrow({ where: { id: lease.id } })
      ).expiresAt.getTime(),
    ).toBeLessThanOrEqual(Date.now());
    expect(notify).toHaveBeenCalledWith(threadId, expect.any(Number));
  });

  it("stops every working member when a group chat gets a bare stop", async () => {
    const working = async (memberBotId: string) => {
      const task = await system.task.create({
        data: {
          spaceId: actor.spaceId,
          botId: memberBotId,
          threadId: groupTarget.threadId,
          userId: actor.userId,
          prompt: "work",
          status: "running",
        },
      });
      return system.run.create({
        data: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          botId: memberBotId,
          threadId: groupTarget.threadId,
          taskId: task.id,
          status: "running",
          trigger: "user",
        },
      });
    };
    const runs = [await working(botId), await working(peerBotId)];

    const result = await send(groupTarget, "stop", "group-stop");
    // A retry of the same send replays the stop instead of failing on its nonce.
    expect((await send(groupTarget, "stop", "group-stop")).runId).toBe(result.runId);

    expect(runs.map((run) => run.id)).toContain(result.runId);
    for (const run of runs) {
      expect(await system.run.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
        status: "cancelled",
      });
    }
    expect(
      await system.run.count({
        where: { threadId: groupTarget.threadId, status: { not: "cancelled" } },
      }),
    ).toBe(0);
    expect(notify).toHaveBeenCalledWith(groupTarget.threadId, expect.any(Number));
  });

  it("stops a background helper a group chat started when it is the only work left", async () => {
    const source = await createThreadMessage(system, {
      threadId: groupTarget.threadId,
      botId,
      role: "bot",
      blocks: [{ kind: "text", text: "Asking Beta to look it up." }],
    });
    const task = await system.task.create({
      data: {
        spaceId: actor.spaceId,
        botId: peerBotId,
        threadId: peerThreadId,
        userId: actor.userId,
        prompt: "look it up",
        status: "running",
      },
    });
    const helper = await system.run.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        botId: peerBotId,
        threadId: peerThreadId,
        taskId: task.id,
        status: "running",
        trigger: "helper",
        sourceMessageId: source.id,
      },
    });

    const result = await send(groupTarget, "stop");

    expect(result.runId).toBe(helper.id);
    expect(await system.run.findUniqueOrThrow({ where: { id: helper.id } })).toMatchObject({
      status: "cancelled",
    });
    expect(await system.run.count({ where: { threadId: groupTarget.threadId } })).toBe(0);
  });

  it("rolls back retirement if accepting the new run fails", async () => {
    const fixture = await waitingCard();
    await createThreadMessage(system, {
      threadId,
      botId,
      role: "bot",
      blocks: [{ kind: "text", text: "Current update" }],
    });
    const failing = prisma.$extends({
      query: {
        run: {
          create() {
            throw new Error("synthetic send failure");
          },
        },
      },
    });
    await expect(
      runAsTenant(actor, () =>
        sendThreadMessage(
          {
            prisma: failing as PrismaClient,
            sandbox: {} as never,
            events: { notify } as never,
            jobs: { enqueue } as never,
          },
          actor,
          privateTarget(),
          { text: "Paris" },
        ),
      ),
    ).rejects.toThrow("synthetic send failure");
    await expectPending(fixture);
    expect(await system.message.count({ where: { threadId, role: "user" } })).toBe(0);
    expect(await system.event.count({ where: { runId: fixture.run.id } })).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  describe("task replies to background helpers", () => {
    async function createHelperFixture(
      opts: {
        target?: ThreadTarget;
        status?: "running" | "waiting_input" | "completed";
        cardBotId?: string;
        recordRunId?: boolean;
        pinnedModel?: { modelProvider: string; modelId: string };
      } = {},
    ) {
      const target = opts.target ?? privateTarget();
      const ownerBotId = opts.cardBotId ?? botId;
      const helperThread = await system.thread.create({
        data: { spaceId: actor.spaceId, userId: actor.userId, helperBotId: ownerBotId },
      });
      const task = await system.task.create({
        data: {
          spaceId: actor.spaceId,
          botId: ownerBotId,
          userId: actor.userId,
          threadId: helperThread.id,
          prompt: "research",
          status: opts.status === "completed" ? "completed" : "running",
        },
      });
      const card = await createThreadMessage(system, {
        threadId: target.threadId,
        botId: ownerBotId,
        role: "bot",
        blocks: [
          {
            kind: "subagent",
            agentId: `agent-${randomUUID()}`,
            name: "Research",
            task: "Find options",
            status: opts.status === "completed" ? "completed" : "running",
            ...(opts.status === "completed" ? { result: "Done" } : {}),
          },
        ],
      });
      const helperRun = await system.run.create({
        data: {
          spaceId: actor.spaceId,
          botId: ownerBotId,
          userId: actor.userId,
          threadId: helperThread.id,
          taskId: task.id,
          status: opts.status ?? "running",
          trigger: BACKGROUND_HELPER_TRIGGER,
          sourceMessageId: card.id,
          leaseOwner: (opts.status ?? "running") === "running" ? "worker-1" : null,
          leaseFence: (opts.status ?? "running") === "running" ? 1 : 0,
          ...(opts.pinnedModel ? { ...opts.pinnedModel, modelPinned: true } : {}),
        },
      });
      if (opts.recordRunId !== false) {
        const blocks = storedMessageBlocks(card).map((b) =>
          b.kind === "subagent" ? { ...b, runId: helperRun.id } : b,
        );
        await system.message.update({ where: { id: card.id }, data: { blocks } });
      }
      return { card, helperRun, helperThread, target };
    }

    it("steers an active helper with task_reply origin, marks claimed steering externalSafe: false, and supports legacy cards without runId", async () => {
      const fx = await createHelperFixture({ recordRunId: false });
      const res = await runAsTenant(actor, () =>
        sendThreadMessage(
          { prisma, sandbox: {} as never, events: { notify } as never, jobs: { enqueue } as never },
          actor,
          fx.target,
          { text: "Focus on downtown", replyToMessageId: fx.card.id, taskReply: true },
        ),
      );
      expect(res.runId).toBe(fx.helperRun.id);

      const steeringRow = await system.steeringMessage.findFirst({
        where: { runId: fx.helperRun.id },
      });
      expect(steeringRow?.originTrigger).toBe(TASK_REPLY_STEERING_ORIGIN);

      const claimed = await claimSteering(system, {
        threadId: fx.helperThread.id,
        botId,
        runId: fx.helperRun.id,
        leaseOwner: "worker-1",
        leaseFence: 1,
        seenIds: [],
      });
      expect(claimed).toHaveLength(1);
      const claimEvent = await system.event.findFirst({
        where: { runId: fx.helperRun.id, type: "run.steering.claimed" },
      });
      expect(claimEvent?.payload).toMatchObject({ externalSafe: false });
    });

    it("resumes a waiting_input helper from an attachment-only reply and keeps imageHandling: file transformation", async () => {
      const fx = await createHelperFixture({ status: "waiting_input" });
      await createThreadMessage(system, {
        threadId: fx.target.threadId,
        botId,
        role: "bot",
        runId: fx.helperRun.id,
        blocks: [{ kind: "ask", text: "Upload the invoice", status: "pending" }],
      });
      const artifact = await system.artifact.create({
        data: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          botId,
          name: "invoice.png",
          mimeType: "image/png",
          size: 120,
          hash: "a".repeat(64),
          storageKey: `test/${randomUUID()}.png`,
        },
      });

      const res = await runAsTenant(actor, () =>
        sendThreadMessage(
          { prisma, sandbox: {} as never, events: { notify } as never, jobs: { enqueue } as never },
          actor,
          fx.target,
          {
            artifactIds: [artifact.id],
            imageHandling: "file",
            replyToMessageId: fx.card.id,
            taskReply: true,
          },
        ),
      );

      expect(res.runId).toBe(fx.helperRun.id);
      const updatedRun = await system.run.findUniqueOrThrow({ where: { id: fx.helperRun.id } });
      expect(updatedRun.status).toBe("queued");

      const copy = await system.message.findFirst({
        where: { threadId: fx.helperThread.id, role: "user" },
      });
      const copyBlocks = copy ? storedMessageBlocks(copy) : [];
      // imageHandling: "file" must stay a file block in the helper thread, never revert to an image block.
      expect(copyBlocks).toEqual([
        expect.objectContaining({ kind: "file", artifactId: artifact.id, name: "invoice.png" }),
      ]);
    });

    it("records a task answer even when no helper steering copy is needed", async () => {
      const fx = await createHelperFixture({ status: "waiting_input" });
      await createThreadMessage(system, {
        threadId,
        botId,
        role: "bot",
        runId: fx.helperRun.id,
        blocks: [{ kind: "ask", text: "Which invoice?", status: "pending" }],
      });
      const result = await runAsTenant(actor, () =>
        sendThreadMessage(
          { prisma, sandbox: {} as never, events: { notify } as never, jobs: { enqueue } as never },
          actor,
          fx.target,
          { text: "The private one", replyToMessageId: fx.card.id, taskReply: true },
        ),
      );
      const answer = await system.message.findUniqueOrThrow({
        where: { threadId_seq: { threadId, seq: result.seq } },
      });
      expect(
        await system.event.findFirst({
          where: { runId: fx.helperRun.id, type: "run.task_reply.answered" },
        }),
      ).toMatchObject({
        payload: { messageId: answer.id },
      });
      expect(await system.steeringMessage.count({ where: { runId: fx.helperRun.id } })).toBe(0);
    });

    it.each(["failed", "answered-then-failed", "completed"] as const)(
      "recovers a text-only answer only if its helper still owes a reply: %s",
      async (ending) => {
        const fx = await createHelperFixture({
          status: "waiting_input",
          pinnedModel: { modelProvider: "openai", modelId: "gpt-4o" },
        });
        await createThreadMessage(system, {
          threadId,
          botId,
          role: "bot",
          runId: fx.helperRun.id,
          blocks: [{ kind: "ask", text: "Which day?", status: "pending" }],
        });
        const clientNonce = randomUUID();
        const submit = () =>
          runAsTenant(actor, () =>
            sendThreadMessage(
              {
                prisma,
                sandbox: {} as never,
                events: { notify } as never,
                jobs: { enqueue } as never,
              },
              actor,
              fx.target,
              { text: "Tuesday", replyToMessageId: fx.card.id, taskReply: true, clientNonce },
            ),
          );
        const [receipt, retry] = await Promise.all([submit(), submit()]);
        expect(retry).toEqual(receipt);
        expect(receipt.runId).toBe(fx.helperRun.id);
        const answer = await system.message.findUniqueOrThrow({
          where: { threadId_clientNonce: { threadId, clientNonce } },
        });
        const helper = await system.run.update({
          where: { id: fx.helperRun.id },
          data: { status: "running" },
        });
        if (ending === "answered-then-failed") {
          await createThreadMessage(system, {
            threadId: helper.threadId,
            botId,
            role: "bot",
            runId: helper.id,
            blocks: [{ kind: "text", text: "Tuesday is confirmed." }],
          });
        }
        const status = ending === "completed" ? "completed" : "failed";
        await system.run.update({ where: { id: helper.id }, data: { status } });
        await returnHelperOutcome({ prisma: system, events: { notify } }, helper, {
          status,
          text: status === "completed" ? "Tuesday is confirmed." : "Interrupted",
        });
        expect(await submit()).toEqual(receipt);
        const rows = await system.steeringMessage.findMany({ where: { messageId: answer.id } });
        if (ending !== "failed") {
          expect(rows).toEqual([]);
          return;
        }
        expect(rows).toMatchObject([
          {
            originTrigger: TASK_REPLY_STEERING_ORIGIN,
            runId: null,
            modelProvider: "openai",
            modelId: "gpt-4o",
          },
        ]);
        await system.run.updateMany({
          where: { delegatedFromRunId: helper.id },
          data: { status: "completed" },
        });
        const continued = await system.$transaction((tx) =>
          createPendingSteeringRun(tx, {
            spaceId: actor.spaceId,
            threadId,
            botId,
          }),
        );
        expect(await system.run.findUniqueOrThrow({ where: { id: continued! } })).toMatchObject({
          trigger: "follow_up",
          sourceMessageId: answer.id,
          modelPinned: true,
        });
      },
    );

    it("keeps an in-app task reply and its derived messages out of linked chat history", async () => {
      const fx = await createHelperFixture({ status: "waiting_input" });
      const ask = await createThreadMessage(system, {
        threadId,
        botId,
        role: "bot",
        runId: fx.helperRun.id,
        blocks: [{ kind: "ask", text: "Which invoice?", status: "pending" }],
      });
      const accepted = await runAsTenant(actor, () =>
        sendThreadMessage(
          { prisma, sandbox: {} as never, events: { notify } as never, jobs: { enqueue } as never },
          actor,
          fx.target,
          { taskReply: true, replyToMessageId: fx.card.id, text: "Synthetic invoice B" },
        ),
      );
      const answer = await system.message.findUniqueOrThrow({
        where: { threadId_seq: { threadId, seq: accepted.seq } },
      });
      const helper = await system.run.update({
        where: { id: fx.helperRun.id },
        data: { status: "completed" },
      });
      await returnHelperOutcome({ prisma: system, events: { notify } }, helper, {
        status: "completed",
        text: "Selected synthetic invoice B",
      });
      const wake = await system.run.findFirstOrThrow({ where: { delegatedFromRunId: helper.id } });
      const result = await createThreadMessage(system, {
        threadId,
        botId,
        role: "bot",
        runId: wake.id,
        blocks: [{ kind: "text", text: "Selected synthetic invoice B" }],
      });
      const direct = await createThreadMessage(system, {
        threadId,
        role: "user",
        blocks: [{ kind: "text", text: "Hello" }],
      });
      const scope = { ...actor, threadId, botId };
      const history = async (excludePrivateTasks: boolean) =>
        (
          await loadRunHistoryMessages(
            system,
            { ...scope, id: "later-run" },
            100,
            undefined,
            undefined,
            {
              excludePrivateTasks,
            },
          )
        ).map(({ id }) => id);
      expect(await history(true)).toEqual([direct.id]);
      expect(await history(false)).toEqual([direct.id, result.id, answer.id, ask.id, fx.card.id]);
      expect(
        (
          await readHistory(
            system,
            { ...scope, excludePrivateTasks: true },
            { messageId: answer.id },
          )
        ).messages,
      ).toEqual([]);
      expect(
        (
          await readHistory(
            system,
            { ...scope, excludePrivateTasks: true },
            { messageId: direct.id },
          )
        ).messages.map(({ messageId }) => messageId),
      ).toEqual([direct.id]);
    });

    it("checks a working helper's pinned text-only model before accepting images", async () => {
      const fx = await createHelperFixture({
        status: "running",
        pinnedModel: { modelProvider: "openrouter", modelId: "deepseek/deepseek-v4-pro" },
      });
      const image = await privateImage();
      await expect(
        runAsTenant(actor, () =>
          sendThreadMessage(
            {
              prisma,
              sandbox: {} as never,
              events: { notify } as never,
              jobs: { enqueue } as never,
            },
            actor,
            fx.target,
            {
              artifactIds: [image.id],
              imageHandling: "confirm",
              replyToMessageId: fx.card.id,
              taskReply: true,
            },
          ),
        ),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        data: { reason: "model_image_input_unsupported" },
      });
      expect(await system.message.count({ where: { threadId, role: "user" } })).toBe(0);
    });

    it.each(["bot", "group"] as const)(
      "queues and replays a %s task reply behind takeover, then links the continuation's answer",
      async (kind) => {
        const target = kind === "bot" ? privateTarget() : groupTarget;
        const fx = await createHelperFixture({ target, status: "completed" });
        const holding = await send(target, "Working on something else");
        await system.run.update({
          where: { id: holding.runId },
          data: { status: "waiting_takeover" },
        });
        const clientNonce = randomUUID();
        const release = vi.fn(async () => undefined);
        const submit = () =>
          runAsTenant(actor, () =>
            sendThreadMessage(
              {
                prisma,
                sandbox: {} as never,
                events: { notify } as never,
                jobs: { enqueue } as never,
              },
              actor,
              target,
              {
                text: "Revise the result",
                taskReply: true,
                replyToMessageId: fx.card.id,
                clientNonce,
              },
              release,
            ),
          );
        const receipt = await submit();
        expect(receipt.runIds).toEqual([holding.runId]);
        expect(await submit()).toEqual(receipt);
        const message = await system.message.findUniqueOrThrow({
          where: { threadId_clientNonce: { threadId: target.threadId, clientNonce } },
        });
        expect(message.runId).toBeNull();
        expect(
          await system.steeringMessage.findFirst({ where: { messageId: message.id } }),
        ).toMatchObject({ runId: null, originTrigger: TASK_REPLY_STEERING_ORIGIN });
        expect(await system.run.count({ where: { threadId: target.threadId } })).toBe(1);

        await system.run.update({ where: { id: holding.runId }, data: { status: "completed" } });
        const continuation = await system.$transaction((tx) =>
          createPendingSteeringRun(tx, {
            spaceId: actor.spaceId,
            threadId: target.threadId,
            botId,
          }),
        );
        expect(continuation).toBeTruthy();
        expect(await submit()).toEqual(receipt);
        expect(release).not.toHaveBeenCalled();
        const run = await system.run.update({
          where: { id: continuation! },
          data: { status: "running", leaseFence: 1, leaseOwner: "worker" },
        });
        const attempt = await system.attempt.create({
          data: { runId: run.id, fence: 1, status: "running" },
        });
        await finalizeRun(system, {
          spaceId: actor.spaceId,
          threadId: target.threadId,
          botId,
          runId: run.id,
          taskId: run.taskId,
          attemptId: attempt.id,
          leaseFence: 1,
          leaseOwner: "worker",
          outcome: "completed",
          blocks: [{ kind: "text", text: "Revised" }],
        });
        expect(
          await system.message.findFirst({ where: { runId: run.id, role: "bot" } }),
        ).toMatchObject({ replyToMessageId: message.id });
        expect(
          await system.event.findFirst({
            where: { runId: run.id, type: "thread.message.created" },
          }),
        ).toMatchObject({ payload: { replyToMessageId: message.id } });
      },
    );

    it("accepts a task reply to a pinned active helper even when noModel is true", async () => {
      const fx = await createHelperFixture({
        pinnedModel: { modelProvider: "openai", modelId: "gpt-4o" },
      });
      const res = await runAsTenant(actor, () =>
        sendThreadMessage(
          {
            prisma,
            sandbox: {} as never,
            events: { notify } as never,
            jobs: { enqueue } as never,
            admit: async () => ({ noModel: true }),
          },
          actor,
          fx.target,
          { text: "Keep going", replyToMessageId: fx.card.id, taskReply: true },
        ),
      );
      expect(res.runId).toBe(fx.helperRun.id);
    });

    it("replays a committed task reply after teaching starts, but does not admit a fresh one", async () => {
      const fx = await createHelperFixture({ status: "completed" });
      const holding = await send(fx.target, "A different request");
      await system.run.update({ where: { id: holding.runId }, data: { status: "running" } });
      const deps = {
        prisma,
        jobs: { enqueue },
        events: { notify },
        secrets: {},
        sandbox: {},
        env: { agentRuntime: "scripted" },
      } as unknown as RouterDeps;
      const submit = (clientNonce: string) =>
        runAsTenant(actor, () =>
          sendAsUser(deps, actor, {
            botId,
            expectedThreadId: threadId,
            text: "Revise",
            taskReply: true,
            replyToMessageId: fx.card.id,
            clientNonce,
          }),
        );
      const nonce = randomUUID();
      const receipt = await submit(nonce);
      expect(receipt.runId).toBe(holding.runId);
      await system.taughtSkill.create({
        data: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          botId,
          goal: "Use the test inbox",
          status: "recording",
        },
      });
      expect(await submit(nonce)).toEqual(receipt);
      await expect(submit(randomUUID())).rejects.toThrow("Stop teaching first");
      expect(await system.message.count({ where: { replyToMessageId: fx.card.id } })).toBe(1);
    });

    it("refuses taskReply with ClientError CONFLICT when the card is gone or its group bot was removed", async () => {
      await expect(
        runAsTenant(actor, () =>
          sendThreadMessage(
            {
              prisma,
              sandbox: {} as never,
              events: { notify } as never,
              jobs: { enqueue } as never,
            },
            actor,
            privateTarget(),
            { text: "hello", replyToMessageId: randomUUID(), taskReply: true },
          ),
        ),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ClientError &&
          err.kind === "CONFLICT" &&
          err.message === "This task is no longer in the chat.",
      );

      const fx = await createHelperFixture({ target: groupTarget, cardBotId: peerBotId });
      await system.bot.create({
        data: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          name: "Third member",
          color: "primary",
          groupMembers: { create: { groupId: groupTarget.groupId } },
        },
      });
      await system.chatGroupMember.deleteMany({
        where: { groupId: groupTarget.groupId, botId: peerBotId },
      });
      await expect(
        runAsTenant(actor, () =>
          sendThreadMessage(
            {
              prisma,
              sandbox: {} as never,
              events: { notify } as never,
              jobs: { enqueue } as never,
            },
            actor,
            groupTarget,
            { text: "hello", replyToMessageId: fx.card.id, taskReply: true },
          ),
        ),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ClientError &&
          err.kind === "CONFLICT" &&
          err.message === "This task's bot is no longer in the chat.",
      );
    });

    it("keeps finished task replies off unrelated active runs and ignores stop, while ordinary quote-reply stop still cancels", async () => {
      const fx = await createHelperFixture({ status: "completed" });
      // Start an unrelated active run for the same bot in the main chat.
      const chatTask = await system.task.create({
        data: {
          spaceId: actor.spaceId,
          botId,
          userId: actor.userId,
          threadId,
          prompt: "other work",
          status: "running",
        },
      });
      const activeChatRun = await system.run.create({
        data: {
          spaceId: actor.spaceId,
          botId,
          userId: actor.userId,
          threadId,
          taskId: chatTask.id,
          status: "running",
          trigger: "user",
        },
      });
      const releaseTakeover = vi.fn().mockResolvedValue(undefined);

      await runAsTenant(actor, () =>
        sendThreadMessage(
          { prisma, sandbox: {} as never, events: { notify } as never, jobs: { enqueue } as never },
          actor,
          fx.target,
          { text: "stop", replyToMessageId: fx.card.id, taskReply: true },
          releaseTakeover,
        ),
      );

      // The unrelated active run is NOT cancelled, NOT steered directly, and takeover is NOT released.
      expect(releaseTakeover).not.toHaveBeenCalled();
      expect(await system.run.findUniqueOrThrow({ where: { id: activeChatRun.id } })).toMatchObject(
        { status: "running" },
      );
      const queued = await system.steeringMessage.findFirst({
        where: { botId, originTrigger: TASK_REPLY_STEERING_ORIGIN },
      });
      expect(queued?.runId).toBeNull();

      // An ordinary quote-reply "stop" (without taskReply: true, e.g. from mobile) STILL stops active work.
      await runAsTenant(actor, () =>
        sendThreadMessage(
          { prisma, sandbox: {} as never, events: { notify } as never, jobs: { enqueue } as never },
          actor,
          fx.target,
          { text: "stop", replyToMessageId: fx.card.id },
        ),
      );
      expect(await system.run.findUniqueOrThrow({ where: { id: activeChatRun.id } })).toMatchObject(
        { status: "cancelled" },
      );
    });
  });
});
