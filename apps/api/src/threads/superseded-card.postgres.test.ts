import { randomUUID } from "node:crypto";
import type { Actor, MessageBlock } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  createThreadMessage,
  installSecurityEventStore,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ThreadTarget } from "./thread-target.js";
import { sendThreadMessage } from "./thread-target.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(databaseUrl);
const ORIGIN = "https://login.example.test";

describe.skipIf(!enabled)("a new message past a click card (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let system: PrismaClient;
  let close: () => Promise<void>;
  let actor: Actor;
  let botId: string;
  let threadId: string;
  const enqueue = vi.fn().mockResolvedValue(undefined);
  const notify = vi.fn().mockResolvedValue(undefined);

  beforeAll(() => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    system = asSystem(prisma);
    installSecurityEventStore(prisma);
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
        address: `superseded-card-${randomUUID()}`,
      }),
    );
    ({ botId, threadId } = identity);
    actor = { spaceId: identity.spaceId, userId: identity.userId } as Actor;
  });
  afterEach(async () => {
    if (!actor) return;
    await system.securityEvent.deleteMany({ where: { userId: actor.userId } });
    await system.messagingIdentity.deleteMany({ where: { userId: actor.userId } });
    await system.organization.deleteMany({ where: { id: actor.spaceId } });
    await system.user.deleteMany({ where: { id: actor.userId } });
  });
  afterAll(async () => {
    installSecurityEventStore(undefined);
    await close?.();
  });

  const target = () => ({ kind: "bot", botId, threadId, bot: { computer: null } }) as ThreadTarget;
  const send = (text = "Do the other site first") =>
    runAsTenant(actor, () =>
      sendThreadMessage(
        { prisma, sandbox: {} as never, events: { notify } as never, jobs: { enqueue } as never },
        actor,
        target(),
        { text, clientNonce: randomUUID() },
      ),
    );

  const loginCard: MessageBlock = {
    kind: "ask",
    text: "Sign in",
    status: "pending",
    input: "secret",
    credential: { name: "site_login", origin: ORIGIN, auth: { type: "login" } },
  };

  /** An effect of `runId`'s waiting on its person's click. */
  async function effect(runId: string, kind: "secret" | "approval") {
    const id = randomUUID();
    await system.externalEffect.create({
      data: {
        id,
        spaceId: actor.spaceId,
        runId,
        idempotencyKey: id,
        kind: kind === "approval" ? "send_email" : "request_secret",
        status: "intended",
        request: {},
      },
    });
    return id;
  }

  const approvalCard = (effectId: string): MessageBlock => ({
    kind: "ask",
    text: "Send it?",
    status: "pending",
    approvalEffectId: effectId,
    actions: [
      { id: "allow", label: "Allow once" },
      { id: "deny", label: "Deny" },
    ],
  });

  /** A run of the sender's waiting on `kind`, with the effect its card stands for. */
  async function waiting(kind: "secret" | "approval") {
    const task = await system.task.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        botId,
        threadId,
        prompt: "Sign in",
        status: "waiting_input",
      },
    });
    const run = await system.run.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        botId,
        threadId,
        taskId: task.id,
        status: "waiting_input",
        trigger: "user",
      },
    });
    await system.attempt.create({ data: { runId: run.id, fence: 1, status: "waiting_input" } });
    const effectId = await effect(run.id, kind);
    const card = kind === "approval" ? approvalCard(effectId) : loginCard;
    const message = await createThreadMessage(system, {
      threadId,
      botId,
      runId: run.id,
      role: "bot",
      blocks: [card],
    });
    return { run, message, effectId };
  }

  const card = async (messageId: string) =>
    (await system.message.findUniqueOrThrow({ where: { id: messageId } })).blocks as MessageBlock[];
  const liveRuns = () =>
    system.run.findMany({
      where: { threadId, botId, status: { in: ["queued", "leased", "running", "waiting_input"] } },
      select: { id: true, status: true },
    });

  it.each(["secret", "approval"] as const)(
    "the run waiting on a %s card takes the message and goes on, with no second run",
    async (kind) => {
      const fixture = await waiting(kind);
      const result = await send();
      expect(result.runId).toBe(fixture.run.id);
      expect(await liveRuns()).toEqual([{ id: fixture.run.id, status: "queued" }]);
      expect(await card(fixture.message.id)).toEqual([
        expect.objectContaining({
          status: "answered",
          superseded: true,
          ...(kind === "approval" ? { answer: "deny" } : { dismissed: true }),
        }),
      ]);
      // Nothing is approved or stored: the approval is denied, the secret request dismissed.
      expect(
        await system.externalEffect.findUniqueOrThrow({ where: { id: fixture.effectId } }),
      ).toMatchObject({
        status: kind === "approval" ? "denied" : "completed",
        // The bot is told a newer message came, not that the card was dismissed or denied.
        result:
          kind === "approval"
            ? { superseded: true, error: expect.stringContaining("sent a new message") }
            : { ok: false, superseded: true, note: expect.stringContaining("sent a new message") },
      });
      const sent = await system.message.findFirstOrThrow({ where: { threadId, role: "user" } });
      expect(
        await system.steeringMessage.findMany({
          where: { messageId: sent.id },
          select: { runId: true },
        }),
      ).toEqual([{ runId: fixture.run.id }]);
      expect(enqueue).toHaveBeenCalledWith(
        expect.objectContaining({ payload: expect.objectContaining({ runId: fixture.run.id }) }),
      );
    },
  );

  /** A group of this bot and a peer; later fixtures are made in its chat. */
  async function inGroup() {
    const peer = await system.bot.create({
      data: { spaceId: actor.spaceId, userId: actor.userId, name: "Beta", color: "primary" },
    });
    const group = await system.chatGroup.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        name: "Group",
        members: { create: [{ botId }, { botId: peer.id }] },
        thread: { create: { spaceId: actor.spaceId, userId: actor.userId } },
      },
      include: { thread: true },
    });
    threadId = group.thread!.id;
    return (mentions?: string[]) =>
      runAsTenant(actor, () =>
        sendThreadMessage(
          { prisma, sandbox: {} as never, events: { notify } as never, jobs: { enqueue } as never },
          actor,
          {
            kind: "group",
            groupId: group.id,
            threadId,
            groupName: group.name,
            members: [],
            memberBotIds: [botId, peer.id],
          },
          { text: "Do the other site first", mentions, clientNonce: randomUUID() },
        ),
      );
  }

  it("in a group, the member's run waiting on a card takes the message too", async () => {
    const sendToGroup = await inGroup();
    const fixture = await waiting("secret");
    const result = await sendToGroup([botId]);
    expect(result.runIds).toEqual([fixture.run.id]);
    expect(await liveRuns()).toEqual([{ id: fixture.run.id, status: "queued" }]);
  });

  it.each([
    { named: true, replyOptional: false },
    { named: false, replyOptional: true },
  ])(
    "in a group, the run that goes on replies as a new run for the message would (%o)",
    async ({ named, replyOptional }) => {
      const sendToGroup = await inGroup();
      const fixture = await waiting("approval");
      const result = await sendToGroup(named ? [botId] : undefined);
      expect(result.runIds).toContain(fixture.run.id);
      expect(await system.run.findUniqueOrThrow({ where: { id: fixture.run.id } })).toMatchObject({
        status: "queued",
        groupReplyOptional: replyOptional,
      });
    },
  );

  it("starts a new run told to use a connector the message names, closing the card", async () => {
    const connection = await system.connection.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        connectorId: "composio",
        provider: "fixture",
        displayName: "Notes Hub",
        status: "connected",
      },
    });
    const fixture = await waiting("approval");
    const result = await runAsTenant(actor, () =>
      sendThreadMessage(
        { prisma, sandbox: {} as never, events: { notify } as never, jobs: { enqueue } as never },
        actor,
        target(),
        {
          text: "Do the other site first",
          mentions: [{ kind: "connector", id: connection.id }],
          clientNonce: randomUUID(),
        },
      ),
    );
    expect(result.runId).not.toBe(fixture.run.id);
    expect(await system.run.findUniqueOrThrow({ where: { id: fixture.run.id } })).toMatchObject({
      status: "cancelled",
    });
    expect(await card(fixture.message.id)).toEqual([
      expect.objectContaining({ status: "answered", superseded: true, answer: "deny" }),
    ]);
    const started = await system.run.findUniqueOrThrow({
      where: { id: result.runId },
      select: { task: { select: { prompt: true } } },
    });
    expect(started.task.prompt).toContain("Use these connectors if relevant: Notes Hub.");
  });

  it("ends older waiting runs of the bot, so no old card stays answerable", async () => {
    const older = await waiting("secret");
    const newer = await waiting("approval");
    await system.run.update({
      where: { id: newer.run.id },
      data: { updatedAt: new Date(older.run.updatedAt.getTime() + 1_000) },
    });
    const result = await send();
    expect(result.runId).toBe(newer.run.id);
    expect(await liveRuns()).toEqual([{ id: newer.run.id, status: "queued" }]);
    expect(await system.run.findUniqueOrThrow({ where: { id: older.run.id } })).toMatchObject({
      status: "cancelled",
    });
    expect(await card(older.message.id)).toEqual([
      expect.objectContaining({ status: "answered", superseded: true, dismissed: true }),
    ]);
  });

  it("closes the card but steers the bot's working run instead of resuming a second one", async () => {
    const fixture = await waiting("secret");
    const working = await system.run.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        botId,
        threadId,
        taskId: (await system.run.findUniqueOrThrow({ where: { id: fixture.run.id } })).taskId,
        status: "running",
        trigger: "user",
      },
    });
    const result = await send();
    expect(result.runId).toBe(working.id);
    expect(await system.run.findUniqueOrThrow({ where: { id: fixture.run.id } })).toMatchObject({
      status: "cancelled",
    });
    expect(await liveRuns()).toEqual([{ id: working.id, status: "running" }]);
  });

  it("ends a run waiting on more than one card, closing them all, and starts the one run", async () => {
    const fixture = await waiting("secret");
    const approvalId = await effect(fixture.run.id, "approval");
    await system.message.update({
      where: { id: fixture.message.id },
      data: { blocks: [loginCard, approvalCard(approvalId)] },
    });
    const result = await send();
    expect(result.runId).not.toBe(fixture.run.id);
    expect(await liveRuns()).toEqual([{ id: result.runId, status: "queued" }]);
    expect(await system.run.findUniqueOrThrow({ where: { id: fixture.run.id } })).toMatchObject({
      status: "cancelled",
    });
    expect(await card(fixture.message.id)).toEqual([
      expect.objectContaining({ status: "answered", superseded: true, dismissed: true }),
      expect.objectContaining({ status: "answered", superseded: true, answer: "deny" }),
    ]);
    expect(
      await system.externalEffect.findUniqueOrThrow({ where: { id: approvalId } }),
    ).toMatchObject({ status: "denied", result: { superseded: true } });
  });

  it("leaves a run waiting only on a question to the question path", async () => {
    const fixture = await waiting("secret");
    const question: MessageBlock = { kind: "ask", text: "Which site?", status: "pending" };
    await system.message.update({
      where: { id: fixture.message.id },
      data: { blocks: [question] },
    });
    await send();
    const [answered] = await card(fixture.message.id);
    expect(answered).toMatchObject({ status: "answered" });
    expect(answered).not.toHaveProperty("superseded");
  });

  it("logs every approval a new message denies, older runs' included", async () => {
    const older = await waiting("approval");
    const newer = await waiting("approval");
    await system.run.update({
      where: { id: newer.run.id },
      data: { updatedAt: new Date(older.run.updatedAt.getTime() + 1_000) },
    });
    await send();
    const events = await system.securityEvent.findMany({
      where: { userId: actor.userId, type: "approval.decided" },
      select: { metadata: true },
    });
    expect(events.map((event) => event.metadata)).toEqual(
      expect.arrayContaining(
        [older, newer].map((fixture) =>
          expect.objectContaining({
            decision: "deny",
            effectId: fixture.effectId,
            runId: fixture.run.id,
            by: "new_message",
          }),
        ),
      ),
    );
    expect(events).toHaveLength(2);
  });
});
