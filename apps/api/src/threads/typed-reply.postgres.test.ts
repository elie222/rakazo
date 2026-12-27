import { randomUUID } from "node:crypto";
import type { Actor, MessageBlock, OutgoingDraft } from "@rakazo/contracts";
import { ALLOW_ANY_SITE_ANSWER, FIRST_BOT_SPAWN_KEY, outgoingDraftAnswer } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  answerRunInput,
  asSystem,
  claimSteering,
  createDb,
  createPendingSteeringRun,
  createThreadMessage,
  installSecurityEventStore,
  loadRunTurnCheckpoint,
  provisionMessagingIdentity,
  RUN_TURN_CHECKPOINT_KIND,
  runAsSystem,
  runAsTenant,
  SpaceDeletionInProgressError,
} from "@rakazo/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sendThreadMessage } from "./thread-dispatch.js";
import type { ThreadTarget } from "./thread-target.js";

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

  const capture = vi.fn();
  const privateTarget = () =>
    ({
      kind: "bot",
      botId,
      threadId,
      bot: { computer: null, spawnKey: FIRST_BOT_SPAWN_KEY },
    }) as ThreadTarget;
  function send(target: ThreadTarget, text = "Paris", clientNonce: string = randomUUID()) {
    return runAsTenant(actor, () =>
      sendThreadMessage(
        {
          prisma,
          analytics: { capture } as never,
          sandbox: {} as never,
          events: { notify } as never,
          jobs: { enqueue } as never,
        },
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

  it.each([
    ["bot", "user"],
    ["group", "user"],
    ["bot", "reaction"],
    ["bot", "follow_up"],
  ] as const)(
    "routes a %s helper reply for a %s run and refuses stale sends",
    async (kind, trigger) => {
      const target = kind === "group" ? groupTarget : privateTarget();
      const parent = await send(target);
      const card = await createThreadMessage(system, {
        threadId: target.threadId,
        botId,
        role: "bot",
        blocks: [
          {
            kind: "subagent",
            agentId: "scout",
            name: "Scout",
            task: "Find venues",
            status: "running",
          },
        ],
      });
      const thread = await system.thread.create({ data: { ...actor, helperBotId: botId } });
      const scope = { spaceId: actor.spaceId, userId: actor.userId, botId, threadId: thread.id };
      const task = await system.task.create({
        data: { ...scope, prompt: "Find venues", status: "running" },
      });
      const helper = await system.run.create({
        data: {
          ...scope,
          taskId: task.id,
          status: "running",
          trigger: "helper",
          sourceMessageId: card.id,
          delegatedFromRunId: parent.runId,
          leaseOwner: "worker",
          leaseFence: 1,
        },
      });
      const reply = (clientNonce: string) =>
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
            { text: "stop", clientNonce, replyToMessageId: card.id, helperReply: true },
          ),
        );
      await system.run.update({ where: { id: helper.id }, data: { userId: randomUUID() } });
      await expect(reply("not-owner")).rejects.toMatchObject({ code: "FORBIDDEN" });
      await system.run.update({ where: { id: helper.id }, data: { userId: actor.userId } });
      await system.run.update({ where: { id: parent.runId }, data: { trigger: "messaging" } });
      await expect(reply("external")).rejects.toMatchObject({ code: "CONFLICT" });
      await system.run.update({ where: { id: parent.runId }, data: { trigger } });
      expect((await reply("first")).runIds).toEqual([helper.id]);
      expect((await reply("first")).runIds).toEqual([helper.id]);
      const claimed = await runAsSystem("claim helper reply", () =>
        claimSteering(system, {
          threadId: thread.id,
          botId,
          runId: helper.id,
          leaseOwner: "worker",
          leaseFence: 1,
          seenIds: [],
        }),
      );
      expect(claimed.map((item) => item.text)).toEqual(["stop"]);
      await system.run.update({ where: { id: helper.id }, data: { status: "waiting_input" } });
      await expect(reply("paused")).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await system.message.count({ where: { replyToMessageId: card.id } })).toBe(1);
      expect((await system.run.findUniqueOrThrow({ where: { id: parent.runId } })).status).toBe(
        "queued",
      );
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
  /** The audit's record of an answer that settles `effectId`. */
  async function auditOf(effectId: string, answer: () => Promise<boolean>) {
    installSecurityEventStore(system);
    try {
      await expect(answer()).resolves.toBe(true);
    } finally {
      installSecurityEventStore(undefined);
    }
    const event = await system.securityEvent.findFirstOrThrow({
      where: { type: "approval.decided", metadata: { path: ["effectId"], equals: effectId } },
    });
    return event.metadata;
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

  it("leaves computer control with the user on a transcript send and replay", async () => {
    const { run } = await waitingCard();
    const wait = (id: string) =>
      system.run.update({ where: { id }, data: { status: "waiting_takeover" } });
    await wait(run.id);
    const release = vi.fn().mockResolvedValue(undefined);
    const clientNonce = randomUUID();
    const submit = () =>
      runAsTenant(actor, () =>
        sendThreadMessage(
          { prisma, sandbox: {} as never, events: { notify } as never, jobs: { enqueue } as never },
          actor,
          privateTarget(),
          { meetingTranscript: "Done", clientNonce },
          release,
        ),
      );
    const sent = await submit();
    expect(sent.runId).not.toBe(run.id);
    expect(await system.steeringMessage.count({ where: { runId: run.id } })).toBe(0);
    await wait(sent.runId!);
    enqueue.mockClear();
    expect((await submit()).runId).toBe(sent.runId);
    expect(release).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("keeps a pending question open when meeting speech arrives", async () => {
    const { run } = await waitingCard({
      kind: "ask",
      text: "Which city?",
      status: "pending",
    });
    const result = await runAsTenant(actor, () =>
      sendThreadMessage(
        { prisma, sandbox: {} as never, events: { notify } as never, jobs: { enqueue } as never },
        actor,
        privateTarget(),
        { meetingTranscript: "Paris" },
      ),
    );
    expect(result.runId).not.toBe(run.id);
    expect(await system.run.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
      status: "waiting_input",
    });
    await createThreadMessage(system, {
      threadId,
      botId,
      runId: result.runId,
      role: "bot",
      blocks: [{ kind: "text", text: "Transcript received." }],
    });
    expect((await send(privateTarget(), "Berlin")).runId).toBe(run.id);
  });

  it("uses the owner's first composer reply as the resumed intro's source", async () => {
    capture.mockClear();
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
    expect(
      capture.mock.calls.filter(([, event]) => event.name === "onboarding_opener_answered"),
    ).toEqual([
      [
        actor.userId,
        { name: "onboarding_opener_answered", opener: "intro_ask", method: "freeform" },
      ],
    ]);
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

  it("validates the full selection before resuming with the offered labels in card order", async () => {
    const { run, task, message } = await waitingCard({ ...question, multiple: true });
    const submit = (choiceIds: string[]) =>
      runAsTenant(actor, () =>
        answerRunInput(prisma, {
          spaceId: actor.spaceId,
          threadId,
          runId: run.id,
          messageId: message.id,
          answeredByUserId: actor.userId,
          answer: "",
          choiceIds,
        }),
      );
    for (const invalid of [[], ["choice-1", "choice-1"], ["choice-1", "unknown"]]) {
      await expect(submit(invalid)).rejects.toThrow("Select one or more");
    }
    expect(await submit(["choice-2", "choice-1"])).toBe(true);
    expect(await submit(["choice-1"])).toBe(false);
    expect(await system.message.findUniqueOrThrow({ where: { id: message.id } })).toMatchObject({
      blocks: [
        expect.objectContaining({
          status: "answered",
          answer: "Berlin, Paris",
          selectedIds: ["choice-1", "choice-2"],
        }),
      ],
    });
    expect(await system.task.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({
      prompt: "Selected choice choice-1: Berlin\nSelected choice choice-2: Paris",
    });
  });

  it.each([[], ["choice-2"]].map((choiceIds) => ({ choiceIds })))(
    "keeps a custom answer with $choiceIds",
    async ({ choiceIds }) => {
      const { run, task, message } = await waitingCard({ ...question, multiple: true });
      expect(
        await runAsTenant(actor, () =>
          answerRunInput(prisma, {
            spaceId: actor.spaceId,
            threadId,
            runId: run.id,
            messageId: message.id,
            answeredByUserId: actor.userId,
            answer: " Lisbon ",
            choiceIds,
          }),
        ),
      ).toBe(true);
      expect(await system.message.findUniqueOrThrow({ where: { id: message.id } })).toMatchObject({
        blocks: [
          expect.objectContaining({
            selectedIds: choiceIds,
            otherAnswer: "Lisbon",
            answer: choiceIds.length ? "Paris, Lisbon" : "Lisbon",
          }),
        ],
      });
      expect(await system.task.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({
        prompt: choiceIds.length
          ? "Selected choice choice-2: Paris\nOther: Lisbon"
          : "Other: Lisbon",
      });
    },
  );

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

  it("saves edited recipients only from an email card that offers it, and never a rule", async () => {
    const address = { name: `mail-${randomUUID().slice(0, 8)}`, botId };
    await system.botEmailAddress.create({ data: address });
    await system.user.update({
      where: { id: actor.userId },
      data: { botEmailOwnerApprovals: true },
    });
    const request = { to: ["sam@example.test"], subject: "Handoff", text: "Before edits" };
    const values = {
      kind: "email",
      to: "sam@example.test",
      subject: "Handoff",
      body: "Before edits",
    } as const;
    const edited = { ...values, to: "taylor@example.test", cc: "kim@example.test" };
    const waitingEmail = async (offered: boolean) => {
      const effectId = randomUUID();
      const fixture = await waitingCard({
        kind: "ask",
        text: "Email",
        status: "pending",
        approvalEffectId: effectId,
        emailRecipients: ["sam@example.test"],
        outgoingDraft: {
          source: "Email",
          keys: { to: "to", cc: "cc", subject: "subject", body: "text" },
          values,
        },
        ...(offered ? {} : { botRule: true as const }),
        actions: [
          { id: "allow", label: "Send" },
          ...(offered ? [{ id: "always", label: "Allow recipients for this bot" }] : []),
          { id: "deny", label: "Discard" },
        ],
      });
      await system.externalEffect.create({
        data: {
          id: effectId,
          spaceId: actor.spaceId,
          runId: fixture.run.id,
          idempotencyKey: effectId,
          kind: "send_email",
          status: "intended",
          request,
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
      return { fixture, effectId, answer };
    };
    const saved = async () => ({
      recipients: (await system.botEmailAddress.findUniqueOrThrow({ where: { botId } }))
        .allowedRecipients,
      rules:
        (await system.userActionApprovalRule.count({ where: { userId: actor.userId } })) +
        (await system.actionApprovalRule.count({ where: { spaceId: actor.spaceId } })),
    });

    // The bot's own Ask made this card, so it never offered to save anything.
    const asked = await waitingEmail(false);
    for (const value of [
      "always",
      outgoingDraftAnswer(values, { always: true }),
      outgoingDraftAnswer(edited, { always: true }),
    ]) {
      await expect(asked.answer(value)).resolves.toBe(false);
      await expectPending(asked.fixture);
    }
    const audit = await auditOf(asked.effectId, () => asked.answer(outgoingDraftAnswer(edited)));
    expect(audit).toMatchObject({ decision: "allow", effectKind: "send_email" });
    expect(JSON.stringify(audit)).not.toMatch(/Handoff|Before edits|example\.test/);
    expect(await saved()).toEqual({ recipients: [], rules: 0 });

    // An Ask the bot gets while a card waits stays, and the offer the card made still holds.
    const waiting = await waitingEmail(true);
    await system.botActionApprovalRule.create({
      data: {
        spaceId: actor.spaceId,
        botId,
        userId: actor.userId,
        effect: "require_approval",
        matchKind: "tool",
        matchValue: "send_email",
      },
    });
    await expect(waiting.answer("always")).resolves.toBe(false);
    await expect(waiting.answer(outgoingDraftAnswer(edited, { always: true }))).resolves.toBe(true);
    expect(await saved()).toEqual({
      recipients: ["taylor@example.test", "kim@example.test"],
      rules: 0,
    });
    await expect(
      system.externalEffect.findUniqueOrThrow({ where: { id: waiting.effectId } }),
    ).resolves.toMatchObject({
      status: "approved",
      approvedEmailRecipients: ["taylor@example.test", "kim@example.test"],
    });
    expect(await system.botActionApprovalRule.findMany({ where: { botId } })).toMatchObject([
      { effect: "require_approval", matchValue: "send_email" },
    ]);
  });

  it("audits an Always email approval without the draft's text", async () => {
    const values = {
      kind: "email",
      to: "sam@example.test",
      subject: "Private subject",
      body: "Private body",
    } as const;
    const effectId = randomUUID();
    const fixture = await waitingCard({
      kind: "ask",
      text: "Mail",
      status: "pending",
      approvalEffectId: effectId,
      outgoingDraft: {
        source: "Mail",
        keys: { to: "to", subject: "subject", body: "body" },
        values,
      },
      actions: [
        { id: "allow", label: "Send" },
        { id: "always", label: "Send and allow recipients" },
        { id: "deny", label: "Discard" },
      ],
    });
    await system.externalEffect.create({
      data: {
        id: effectId,
        spaceId: actor.spaceId,
        runId: fixture.run.id,
        idempotencyKey: effectId,
        kind: "send_email",
        status: "intended",
        request: { to: values.to, subject: values.subject, body: values.body },
      },
    });
    await system.botEmailAddress.create({ data: { name: `audit-${effectId}`, botId } });
    installSecurityEventStore(system);
    try {
      await expect(
        runAsTenant(actor, () =>
          answerRunInput(prisma, {
            spaceId: actor.spaceId,
            threadId,
            runId: fixture.run.id,
            messageId: fixture.message.id,
            answeredByUserId: actor.userId,
            answer: outgoingDraftAnswer(values, { always: true }),
          }),
        ),
      ).resolves.toBe(true);
    } finally {
      installSecurityEventStore(undefined);
    }
    const event = await system.securityEvent.findFirstOrThrow({
      where: { type: "approval.decided", metadata: { path: ["effectId"], equals: effectId } },
    });
    expect(event.metadata).toMatchObject({ decision: "always", effectKind: "send_email" });
    expect(JSON.stringify(event.metadata)).not.toContain("Private");
  });

  it.each([
    [ALLOW_ANY_SITE_ANSWER, "that is granted", false],
    ["allow", "a rule of the bot's own turns into one call", true],
  ])("audits %s for an every-site answer %s", async (decision, _what, botAsks) => {
    const effectId = randomUUID();
    const fixture = await waitingCard({
      kind: "ask",
      text: "Open example.test?",
      status: "pending",
      approvalEffectId: effectId,
      site: "example.test",
      anySite: true,
      actions: [
        { id: "allow", label: "Allow once" },
        { id: "always", label: "Always allow example.test" },
        { id: "deny", label: "Deny" },
      ],
    });
    await system.externalEffect.create({
      data: {
        id: effectId,
        spaceId: actor.spaceId,
        runId: fixture.run.id,
        idempotencyKey: effectId,
        kind: "web_fetch",
        status: "intended",
        request: { url: "https://example.test/page" },
      },
    });
    const everySite = { matchKind: "site", matchValue: "*" };
    if (botAsks)
      await system.botActionApprovalRule.create({
        data: {
          ...everySite,
          spaceId: actor.spaceId,
          botId,
          userId: actor.userId,
          effect: "require_approval",
        },
      });
    const audit = await auditOf(effectId, () =>
      runAsTenant(actor, () =>
        answerRunInput(prisma, {
          spaceId: actor.spaceId,
          threadId,
          runId: fixture.run.id,
          messageId: fixture.message.id,
          answeredByUserId: actor.userId,
          answer: ALLOW_ANY_SITE_ANSWER,
        }),
      ),
    );
    expect(audit).toMatchObject({ decision, effectKind: "web_fetch" });
    expect(
      await system.userActionApprovalRule.findMany({ where: { userId: actor.userId } }),
    ).toMatchObject(botAsks ? [] : [{ ...everySite, effect: "always_allow" }]);
  });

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
});
