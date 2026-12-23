import { randomBytes } from "node:crypto";
import { createRouterClient } from "@orpc/server";
import { routineJobKey } from "@rakazo/adapter-kit";
import {
  botsWithEventRoutines,
  cancelScheduleFromTool,
  loadUserIncomingCalls,
  MAX_ACTIVE_ROUTINES_PER_BOT,
  scheduleCreateError,
  scheduleCreateFields,
  updateScheduleFromTool,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import {
  callRequestClientNonce,
  messageBlockForArtifact,
  routineSkillSnapshot,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  assertCanChangeBot,
  ChatMovedError,
  commitBotUpdate,
  createDb,
  createRepos,
  createThreadEvents,
  createThreadMessageInTransaction,
  IsolationError,
  removeSpaceMember,
  runAsTenant,
} from "@rakazo/db";
import { MarkdownMemoryStore } from "@rakazo/memory";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createOwnedArtifact,
  resolveGroupSendAttachments,
  resolveSendAttachments,
} from "../content/artifacts.js";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { createRoutineTestRun, routineTestTarget } from "../routines/routines.js";
import { deliverWebhookEvent, inboundRoutineOwnerWhere } from "../webhooks/webhook-inbound.js";
import { requireBotThread } from "./bot-thread.js";

// The runtime login applies row-level security as a deployment does; the owner login seeds.
const runtimeUrl = process.env.DATABASE_URL;
const migrationUrl = process.env.DATABASE_MIGRATION_URL;
const enabled =
  process.env.VERIFY_DATABASE && runtimeUrl && migrationUrl && runtimeUrl !== migrationUrl;

describe.skipIf(!enabled)("private chats per member (API, PostgreSQL)", () => {
  const suffix = randomBytes(4).toString("hex");
  const organizationId = `private-org-${suffix}`;
  const spaceId = `private-space-${suffix}`;
  const alice = `private-alice-${suffix}`;
  const bob = `private-bob-${suffix}`;
  const carol = `private-carol-${suffix}`;
  const botId = `private-bot-${suffix}`;
  let owner: ReturnType<typeof createDb>;
  let app: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let db: PrismaClient;
  let sharedThreadId: string;
  const jobs = {
    cancel: vi.fn(),
    enqueue: vi.fn(),
    enqueueIn: vi.fn(),
    enqueueManyIn: vi.fn(),
    cancelIn: vi.fn(),
    close: vi.fn(),
  };
  const memoryProviders = { resolve: vi.fn(async () => null) };
  let duringPut: (() => Promise<unknown>) | undefined;
  const store = {
    put: vi.fn(async () => {
      await duringPut?.();
      return { id: `stored-${suffix}` };
    }),
    remove: vi.fn(async () => undefined),
  };

  const actor = (userId: string): Actor => ({
    spaceId,
    userId,
    email: `${userId}@rakazo.test`,
    isDeploymentOwner: false,
  });
  const as = (userId: string) =>
    createRouterClient(
      createRouter({
        prisma: db,
        env: {},
        events: createThreadEvents(db),
        memory: new MarkdownMemoryStore(db),
        jobs,
        artifacts: store,
        memoryProviders,
      } as unknown as RouterDeps),
      { context: { actor: actor(userId) } },
    );
  const chatOf = async (userId: string) =>
    (await as(userId).bots.list()).find((bot) => bot.id === botId)?.threadId;
  const say = (
    threadId: string,
    userId: string,
    text: string,
    attached?: Parameters<typeof messageBlockForArtifact>[0],
  ) =>
    system.$transaction((tx) =>
      createThreadMessageInTransaction(tx, {
        threadId,
        role: "user",
        authorUserId: userId,
        blocks: [{ kind: "text", text }, ...(attached ? [messageBlockForArtifact(attached)] : [])],
      }),
    );
  const texts = async (userId: string) => {
    const page = await as(userId).threads.messages({ botId });
    return page.messages.flatMap((message) =>
      message.blocks.flatMap((block) => (block.kind === "text" ? [block.text] : [])),
    );
  };
  const finds = async (userId: string, word: string) =>
    (await as(userId).search.query({ q: word })).hits.length > 0;
  const setModeOf = (userId: string, id: string, conversationMode: "shared" | "private") =>
    as(userId).bots.update({ botId: id, conversationMode });
  const setMode = (userId: string, conversationMode: "shared" | "private") =>
    setModeOf(userId, botId, conversationMode);
  const fileRow = (name: string, userId: string, memberUserId: string | null, fileBotId = botId) =>
    system.artifact.create({
      data: {
        spaceId,
        botId: fileBotId,
        userId,
        memberUserId,
        name,
        mimeType: "application/pdf",
        size: 1,
        hash: "fake-hash",
        storageKey: `fake/${suffix}/${name}`,
      },
    });

  beforeAll(async () => {
    owner = createDb(migrationUrl!);
    app = createDb(runtimeUrl!, { poolMax: 4 });
    system = asSystem(owner.prisma);
    db = app.prisma;
    const createdAt = new Date();
    await system.organization.create({
      data: { id: organizationId, name: "Team", slug: organizationId, createdAt },
    });
    for (const [userId, role] of [
      [alice, "owner"],
      [bob, "member"],
      [carol, "member"],
    ] as const) {
      await system.user.create({
        data: { id: userId, name: userId, email: `${userId}@rakazo.test`, emailVerified: true },
      });
      await system.member.create({
        data: { id: `${userId}-member`, organizationId, userId, role, createdAt },
      });
    }
    await system.space.create({ data: { id: spaceId, organizationId, name: "Team" } });
    for (const [userId, role] of [
      [alice, "owner"],
      [bob, "member"],
      [carol, "member"],
    ] as const) {
      await system.spaceMember.upsert({
        where: { spaceId_userId: { spaceId, userId } },
        create: { id: `${userId}-space`, spaceId, organizationId, userId, role, createdAt },
        update: { role },
      });
    }
    await system.bot.create({
      data: { id: botId, spaceId, userId: alice, name: "Scout", color: "#000" },
    });
    sharedThreadId = (await system.thread.create({ data: { spaceId, botId, userId: alice } })).id;
  });

  afterAll(async () => {
    if (!owner) return;
    await system.space.deleteMany({ where: { id: spaceId } });
    await system.user.deleteMany({ where: { id: { in: [alice, bob, carol] } } });
    await system.organization.deleteMany({ where: { id: organizationId } });
    await owner.prisma.$disconnect();
    await owner.pool.end();
    await app.prisma.$disconnect();
    await app.pool.end();
  });

  it("gives each member their own chat while private, and only the creator or owner switches", async () => {
    await say(sharedThreadId, alice, "shared kickoff");
    expect(await chatOf(alice)).toBe(sharedThreadId);
    expect(await chatOf(bob)).toBe(sharedThreadId);
    await expect(setMode(bob, "private")).rejects.toMatchObject({ code: "FORBIDDEN" });

    await setMode(alice, "private");
    const aliceChat = await chatOf(alice);
    const bobChat = await chatOf(bob);
    expect(new Set([aliceChat, bobChat, sharedThreadId]).size).toBe(3);
    await say(aliceChat!, alice, "alicesecret plans");
    await say(bobChat!, bob, "bobsecret plans");
    expect(await texts(alice)).toEqual(["alicesecret plans"]);
    expect(await texts(bob)).toEqual(["bobsecret plans"]);
    expect(await finds(alice, "bobsecret")).toBe(false);
    expect(await finds(bob, "alicesecret")).toBe(false);
    expect(await finds(bob, "bobsecret")).toBe(true);

    // Back to shared: both return to the one chat, and nobody's private words come with them.
    await setMode(alice, "shared");
    expect(await chatOf(bob)).toBe(sharedThreadId);
    expect(await texts(bob)).toEqual(["shared kickoff"]);
    expect(await finds(bob, "alicesecret")).toBe(false);
    expect(await finds(alice, "bobsecret")).toBe(false);
  });

  it("lets only a private bot's creator or a Space owner change what every member's chats run on", async () => {
    const bobBotId = `private-bob-bot-${suffix}`;
    await system.bot.create({
      data: {
        id: bobBotId,
        spaceId,
        userId: bob,
        name: "Bob's",
        color: "#000",
        conversationMode: "private",
      },
    });
    await system.thread.create({ data: { spaceId, botId: bobBotId, userId: bob } });
    const forbidden = { code: "FORBIDDEN" };
    await expect(
      as(carol).bots.update({ botId: bobBotId, instructions: "carol steers" }),
    ).rejects.toMatchObject(forbidden);
    await expect(
      as(carol).bots.restoreInstructions({
        botId: bobBotId,
        versionId: `version-${suffix}`,
        expectedInstructions: "",
      }),
    ).rejects.toMatchObject(forbidden);
    await expect(
      as(carol).bots.setComputer({ botId: bobBotId, mode: "dedicated" }),
    ).rejects.toMatchObject(forbidden);
    await expect(as(carol).bots.archive({ botId: bobBotId })).rejects.toMatchObject(forbidden);
    await expect(as(carol).bots.restore({ botId: bobBotId })).rejects.toMatchObject(forbidden);

    await expect(
      as(bob).bots.update({ botId: bobBotId, instructions: "creator edit" }),
    ).resolves.toMatchObject({ instructions: "creator edit" });
    await expect(
      as(alice).bots.update({ botId: bobBotId, instructions: "owner edit" }),
    ).resolves.toMatchObject({ instructions: "owner edit" });

    await setModeOf(bob, bobBotId, "shared");
    await expect(
      as(carol).bots.update({ botId: bobBotId, instructions: "member edit" }),
    ).resolves.toMatchObject({ instructions: "member edit" });
  });

  it("records a model switch once in the editor's chat, not another member's", async () => {
    const id = `model-${suffix}`;
    await system.bot.create({
      data: {
        id,
        spaceId,
        userId: alice,
        name: "Writer",
        color: "#000",
        conversationMode: "private",
        modelProvider: "example",
        modelId: "previous",
      },
    });
    await system.thread.create({ data: { spaceId, botId: id, userId: alice } });
    const read = async (userId: string) =>
      (await as(userId).threads.messages({ botId: id })).messages;
    expect(await read(bob)).toEqual([]);
    const reset = { botId: id, modelProvider: null, modelId: null };
    await as(alice).bots.update(reset);
    await as(alice).bots.update(reset);
    const messages = await read(alice);
    const blocks = [{ kind: "model_change", name: null }];
    expect(messages).toMatchObject([{ role: "system", blocks }]);
    expect(await read(bob)).toEqual([]);
    expect(
      await system.event.findMany({
        where: { botId: id, type: "thread.message.created" },
        select: { threadId: true, payload: true },
      }),
    ).toMatchObject([
      {
        threadId: messages[0]!.threadId,
        payload: { messageId: messages[0]!.id, role: "system", blocks },
      },
    ]);
  });

  it.each(["private", "shared"] as const)(
    "records a model switch in the chat the editor sees after switching to %s",
    async (conversationMode) => {
      const id = `model-mode-${conversationMode}-${suffix}`;
      await system.bot.create({
        data: {
          id,
          spaceId,
          userId: alice,
          name: "Writer",
          color: "#000",
          conversationMode: conversationMode === "private" ? "shared" : "private",
          modelProvider: "example",
          modelId: "previous",
        },
      });
      const shared = await system.thread.create({ data: { spaceId, botId: id, userId: alice } });
      const before = (await as(alice).bots.list()).find((bot) => bot.id === id)?.threadId;
      await as(alice).bots.update({
        botId: id,
        conversationMode,
        modelProvider: null,
        modelId: null,
      });
      const { messages } = await as(alice).threads.messages({ botId: id });
      expect(messages).toMatchObject([
        { role: "system", blocks: [{ kind: "model_change", name: null }] },
      ]);
      expect(messages[0]!.threadId).not.toBe(before);
      if (conversationMode === "shared") expect(messages[0]!.threadId).toBe(shared.id);
    },
  );

  it("keeps a duplicated private bot private", async () => {
    const sourceId = `private-dup-source-${suffix}`;
    await system.bot.create({
      data: {
        id: sourceId,
        spaceId,
        userId: alice,
        name: "Private original",
        color: "#000",
        conversationMode: "private",
      },
    });
    await system.thread.create({ data: { spaceId, botId: sourceId, userId: alice } });

    const duplicate = await as(alice).bots.duplicate({ botId: sourceId });

    expect(duplicate.conversationMode).toBe("private");
    const stored = await system.bot.findUniqueOrThrow({ where: { id: duplicate.id } });
    expect(stored.conversationMode).toBe("private");
  });

  it("switches only while the bot has no run going in its own chats", async () => {
    const group = await system.chatGroup.create({ data: { spaceId, userId: alice, name: "Team" } });
    const groupThread = await system.thread.create({
      data: { spaceId, userId: alice, groupId: group.id },
    });
    const groupTask = await system.task.create({
      data: {
        spaceId,
        userId: alice,
        botId,
        threadId: groupThread.id,
        prompt: "group",
        status: "running",
      },
    });
    await system.run.create({
      data: {
        spaceId,
        userId: alice,
        botId,
        threadId: groupThread.id,
        taskId: groupTask.id,
        status: "running",
        trigger: "chat",
      },
    });
    const task = await system.task.create({
      data: {
        spaceId,
        userId: bob,
        botId,
        threadId: sharedThreadId,
        prompt: "busy",
        status: "running",
      },
    });
    const run = await system.run.create({
      data: {
        spaceId,
        userId: bob,
        botId,
        threadId: sharedThreadId,
        taskId: task.id,
        status: "running",
        trigger: "chat",
      },
    });
    try {
      await expect(setMode(alice, "private")).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await chatOf(bob)).toBe(sharedThreadId);
      await system.run.update({ where: { id: run.id }, data: { status: "completed" } });
      await setMode(alice, "private");
      const bobChat = (await chatOf(bob))!;
      expect(bobChat).not.toBe(sharedThreadId);
      // A run in another member's private chat counts too, though the switcher cannot see it.
      await system.run.update({
        where: { id: run.id },
        data: { threadId: bobChat, status: "running" },
      });
      await expect(setMode(alice, "shared")).rejects.toMatchObject({ code: "CONFLICT" });
      // A card left unanswered there waits for that chat instead of holding the switch.
      await system.run.update({ where: { id: run.id }, data: { status: "waiting_input" } });
      await setMode(alice, "shared");
      // In the shared chat, where the switcher sees it, a waiting card still holds the switch.
      await system.run.update({ where: { id: run.id }, data: { threadId: sharedThreadId } });
      await expect(setMode(alice, "private")).rejects.toMatchObject({ code: "CONFLICT" });
      await system.run.update({ where: { id: run.id }, data: { status: "completed" } });
    } finally {
      await setMode(alice, "shared");
      await system.chatGroup.deleteMany({ where: { id: group.id } });
      await system.task.deleteMany({ where: { id: task.id } });
    }
  });

  it("delivers routine edits and deletions only into their member's private chat", async () => {
    await setMode(alice, "private");
    const threadId = (await chatOf(bob))!;
    const create = () =>
      as(bob).routines.create({ botId, name: "Daily", prompt: "Read notes", crons: ["0 9 * * *"] });
    const notices = async () =>
      (await as(bob).threads.messages({ botId })).messages.flatMap((message) =>
        message.blocks
          .filter((block) => block.kind === "routine_event")
          .map((block) => [block.change, block.name]),
      );
    const viaTool = await create();
    const deps = { prisma: db, events: createThreadEvents(db), jobs };
    const target = { spaceId, botId, userId: bob, threadId, routineId: viaTool.id };
    await runAsTenant(actor(bob), () =>
      updateScheduleFromTool(deps, { ...target, name: "Tool edit", schedule: {} }),
    );
    await runAsTenant(actor(bob), () =>
      cancelScheduleFromTool(deps, { spaceId, botId, routineId: viaTool.id }),
    );
    const viaApi = await create();
    await as(bob).routines.update({ routineId: viaApi.id, name: "API edit" });
    await as(bob).routines.remove({ routineId: viaApi.id });
    expect(await notices()).toEqual([
      ["created", "Daily"],
      ["updated", "Tool edit"],
      ["deleted", "Tool edit"],
      ["created", "Daily"],
      ["updated", "API edit"],
      ["deleted", "API edit"],
    ]);

    const dormant = await create();
    await setMode(alice, "shared");
    const sharedEvents = () => system.event.count({ where: { threadId: sharedThreadId } });
    const before = await sharedEvents();
    await as(bob).routines.update({ routineId: dormant.id, name: "Private edit" });
    await as(bob).routines.remove({ routineId: dormant.id });
    expect(await notices()).toEqual([]);
    expect(await sharedEvents()).toBe(before);
  });

  it("runs a routine from the shared days now in the caller's own chat once the bot is private", async () => {
    const routine = await system.routine.create({
      data: {
        spaceId,
        botId,
        userId: alice,
        threadId: sharedThreadId,
        name: "Older",
        prompt: "Run morning check",
        crons: [],
      },
    });
    const skill = await system.taughtSkill.create({
      data: {
        spaceId,
        botId,
        userId: alice,
        memberUserId: alice,
        name: "morning check",
        goal: "Review updates",
        status: "saved",
        playbook: { steps: ["Review the overnight report."] },
      },
    });
    await setMode(alice, "private");
    try {
      const { runId } = await as(alice).routines.testRun({ routineId: routine.id });
      const run = await system.run.findUniqueOrThrow({
        where: { id: runId },
        include: { task: true },
      });
      expect(run.task.prompt).toContain("Review the overnight report.");
      expect(run.threadId).toBe(await chatOf(alice));
      expect(run.threadId).not.toBe(sharedThreadId);
    } finally {
      await system.run.updateMany({
        where: { routineId: routine.id },
        data: { status: "cancelled" },
      });
      await system.taughtSkill.delete({ where: { id: skill.id } });
      await setMode(alice, "shared");
      await system.routine.delete({ where: { id: routine.id } });
    }
  });

  it("refuses a routine try read before the bot switched chats", async () => {
    await setMode(alice, "private");
    const routine = await as(bob).routines.create({
      botId,
      name: "Mine",
      prompt: "Mine only",
      crons: ["0 9 * * *"],
    });
    const target = await runAsTenant(actor(bob), () =>
      routineTestTarget(db, createRepos(db), actor(bob), routine.id),
    );
    expect(target.threadId).toBe(await chatOf(bob));
    await setMode(alice, "shared");
    try {
      await expect(
        runAsTenant(actor(bob), () =>
          db.$transaction((tx) =>
            createRoutineTestRun(
              tx,
              actor(bob),
              target,
              routineSkillSnapshot("Mine only", []),
              undefined,
            ),
          ),
        ),
      ).rejects.toBeInstanceOf(ChatMovedError);
      expect(await system.run.count({ where: { routineId: routine.id } })).toBe(0);
    } finally {
      await system.routine.delete({ where: { id: routine.id } });
    }
  });

  it("moves a shared message routine's delivery read before a switch to the chat that is current", async () => {
    const routines = [
      {
        memberUserId: null,
        name: "Team",
        prompt: "Team triage",
        modelProvider: null,
        modelId: null,
        thinkingLevel: null,
      },
    ];
    const deliver = (threadId: string, memberUserId: string | null, key: string) =>
      deliverWebhookEvent(
        { prisma: system, events: createThreadEvents(system), jobs },
        { bot: { id: botId, spaceId, userId: alice }, threadId, memberUserId },
        { prompt: "Inbound message", routines, source: "messaging", idempotencyKey: key },
      );
    const landedIn = async (sent: { messageId?: string }) =>
      (
        await system.message.findUniqueOrThrow({
          where: { id: sent.messageId },
          select: { threadId: true },
        })
      ).threadId;
    const finishRuns = () =>
      system.run.updateMany({ where: { botId }, data: { status: "completed" } });

    await setMode(alice, "private");
    const privateChat = (await chatOf(alice))!;
    await setMode(alice, "shared");
    expect(await landedIn(await deliver(privateChat, alice, `to-shared-${suffix}`))).toBe(
      sharedThreadId,
    );
    await finishRuns();
    await setMode(alice, "private");
    try {
      expect(await landedIn(await deliver(sharedThreadId, null, `to-private-${suffix}`))).toBe(
        privateChat,
      );
    } finally {
      await finishRuns();
      await setMode(alice, "shared");
    }
  });

  it("protects shared scratchpad items after switching to private while members keep their own", async () => {
    await setMode(alice, "shared");
    const item = await as(bob).scratchpad.create({ botId, title: "Team" });
    const itemId = item.id;
    await as(carol).scratchpad.update({ itemId, title: "Shared edit" });
    await setMode(alice, "private");
    expect(await as(bob).scratchpad.list({ botId })).not.toContainEqual(
      expect.objectContaining({ id: itemId }),
    );
    await expect(as(bob).scratchpad.update({ itemId, title: "No" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(as(bob).scratchpad.remove({ itemId })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    const own = await as(bob).scratchpad.create({ botId, title: "Mine" });
    await as(bob).scratchpad.update({ itemId: own.id, title: "Private edit" });
    await as(bob).scratchpad.remove({ itemId: own.id });
    await as(alice).scratchpad.remove({ itemId });
  });

  it("lets a member edit their own private memory but not the bot's", async () => {
    await setMode(alice, "private");
    const botDoc = await system.memoryDocument.create({
      data: {
        spaceId,
        botId,
        userId: alice,
        scope: "bot",
        path: "MEMORY.md",
        content: "team notes",
      },
    });
    await expect(
      as(bob).memory.update({ documentId: botDoc.id, content: "rewritten" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      as(alice).memory.update({ documentId: botDoc.id, content: "creator edit" }),
    ).resolves.toMatchObject({ content: "creator edit" });
    await setMode(alice, "shared");
  });

  it("delivers an event read before a switch to private into the creator's own chat", async () => {
    const before = { bot: { id: botId, spaceId, userId: alice }, threadId: sharedThreadId };
    await setMode(alice, "private");
    const jobs = { enqueue: vi.fn(async () => undefined) };
    const delivered = await runAsTenant(actor(alice), () =>
      deliverWebhookEvent({ prisma: db, events: createThreadEvents(db), jobs }, before, {
        prompt: "webhookcargo",
        routines: [],
        source: "webhook",
        ownerChat: true,
      }),
    );
    const landed = await system.message.findUniqueOrThrow({
      where: { id: delivered.messageId },
      select: { threadId: true },
    });
    expect(landed.threadId).toBe(await chatOf(alice));
    expect(await finds(bob, "webhookcargo")).toBe(false);
    // The delivered turn's run finishes before the bot switches back.
    await system.run.updateMany({ where: { botId }, data: { status: "completed" } });
    await setMode(alice, "shared");
  });

  it("never runs a webhook retry again in the chat a switch moved its creator to", async () => {
    const deps = { prisma: db, events: createThreadEvents(db), jobs };
    const idempotencyKey = `retry-${randomBytes(4).toString("hex")}`;
    const deliver = (threadId: string) =>
      runAsTenant(actor(alice), () =>
        deliverWebhookEvent(
          deps,
          { bot: { id: botId, spaceId, userId: alice }, threadId },
          {
            prompt: "retriedcargo",
            routines: [],
            source: "webhook",
            idempotencyKey,
            ownerChat: true,
          },
        ),
      );
    const first = await deliver(sharedThreadId);
    expect(first).toMatchObject({ ok: true, messageId: expect.any(String) });
    await system.run.updateMany({ where: { botId }, data: { status: "completed" } });
    await setMode(alice, "private");
    const ownChat = (await chatOf(alice))!;
    const before = await system.message.count({ where: { threadId: ownChat } });

    await expect(deliver(ownChat)).resolves.toEqual({ ok: true, ignored: true });
    expect(await system.message.count({ where: { threadId: ownChat } })).toBe(before);
    await setMode(alice, "shared");
  });

  it.each(["webhook", "github", "email"] as const)(
    "excludes private %s routines at lookup and when an in-flight delivery moves to shared",
    async (source) => {
      await setMode(alice, "private");
      const threadId = (await chatOf(alice))!;
      const trigger =
        source === "email"
          ? { emailSenders: "owner" }
          : source === "github"
            ? { githubEnabled: true }
            : { webhookEnabled: true };
      const routine = await system.routine.create({
        data: {
          spaceId,
          botId,
          threadId,
          userId: alice,
          memberUserId: alice,
          name: "Private",
          prompt: "Private notes",
          crons: [],
          active: true,
          ...trigger,
        },
      });
      const lookup = (id: string) =>
        system.routine.findMany({
          where: {
            id: routine.id,
            botId,
            active: true,
            ...trigger,
            ...inboundRoutineOwnerWhere(alice, id),
          },
        });
      const routines = await lookup(threadId);
      expect(routines).toHaveLength(1);
      await setMode(alice, "shared");
      expect(await lookup(sharedThreadId)).toEqual([]);
      const count = () => system.message.count({ where: { threadId: sharedThreadId } });
      const before = await count();
      await expect(
        runAsTenant(actor(alice), () =>
          deliverWebhookEvent(
            { prisma: db, events: createThreadEvents(db), jobs },
            { bot: { id: botId, spaceId, userId: alice }, threadId, memberUserId: alice },
            { prompt: "Inbound event", routines, source, ownerChat: true },
          ),
        ),
      ).resolves.toEqual({ ok: true, ignored: true });
      expect(await count()).toBe(before);
    },
  );

  it("stops offering a ringing member call when the bot returns to shared", async () => {
    await setMode(alice, "private");
    const threadId = (await chatOf(bob))!;
    const callId = `call-${suffix}`;
    await system.$transaction((tx) =>
      createThreadMessageInTransaction(tx, {
        threadId,
        role: "bot",
        botId,
        clientNonce: callRequestClientNonce(callId),
        blocks: [
          {
            kind: "call_request",
            callId,
            reason: "Check in",
            opening: "Hello",
            status: "ringing",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        ],
      }),
    );
    expect(await loadUserIncomingCalls(db, bob)).toContainEqual(
      expect.objectContaining({ threadId }),
    );
    await setMode(alice, "shared");
    expect(await loadUserIncomingCalls(db, bob)).toEqual([]);
  });

  it.each([true, false])(
    "rechecks a pending member edit under the bot lock (event=%s)",
    async (emitBotUpdated) => {
      await setMode(alice, "shared");
      const before = await system.bot.findUniqueOrThrow({ where: { id: botId } });
      await runAsTenant(actor(bob), () => assertCanChangeBot(db, actor(bob), before));
      await setMode(alice, "private");
      await expect(
        runAsTenant(actor(bob), () =>
          commitBotUpdate({
            prisma: db,
            actor: actor(bob),
            spaceId,
            threadId: sharedThreadId,
            botId,
            data: { description: "Pending edit" },
            emitBotUpdated,
            notify: vi.fn(),
          }),
        ),
      ).rejects.toMatchObject({ kind: "FORBIDDEN" });
      expect((await system.bot.findUniqueOrThrow({ where: { id: botId } })).description).toBe(
        before.description,
      );
      await setMode(alice, "shared");
    },
  );

  it("shows no member a private bot's shared computer, from its chats or its status", async () => {
    const computerBotId = `private-computer-bot-${suffix}`;
    const computer = await system.computer.create({
      data: {
        spaceId,
        userId: alice,
        scopeKey: `private-computer-${suffix}`,
        homeKey: `private-computer-${suffix}`,
        kind: "fake",
        state: "running",
      },
    });
    await system.bot.create({
      data: {
        id: computerBotId,
        spaceId,
        userId: alice,
        name: "Driver",
        color: "#000",
        computerId: computer.id,
        conversationMode: "private",
      },
    });
    await system.thread.create({ data: { spaceId, botId: computerBotId, userId: alice } });
    for (const userId of [alice, bob]) {
      const { computer: status } = await as(userId).threads.get({ botId: computerBotId });
      expect(status).toMatchObject({ state: "stopped", screenAvailable: false });
      expect(status?.computerId).toBeUndefined();
      const own = await as(userId).computer.status({ botId: computerBotId });
      expect(own).toMatchObject({ state: "stopped", mode: "dedicated" });
      expect(own.computerId).not.toBe(computer.id);
    }
  });

  it("finds a member's own chat with a private bot, as an app connection does", async () => {
    await setMode(alice, "private");
    try {
      const deps = { prisma: db, events: createThreadEvents(db) };
      const { thread } = await runAsTenant(actor(bob), () =>
        requireBotThread(deps, actor(bob), botId),
      );
      expect(thread.id).toBe(await chatOf(bob));
      expect(thread.id).not.toBe(sharedThreadId);
    } finally {
      await setMode(alice, "shared");
    }
  });

  it("lists a member's private files only to that member", async () => {
    await fileRow("bob-report.pdf", bob, bob);
    const names = async (userId: string) =>
      (await as(userId).artifacts.listSpace({})).items.map((item) => item.name);
    expect(await names(bob)).toContain("bob-report.pdf");
    expect(await names(alice)).not.toContain("bob-report.pdf");
  });

  it("clears one member's private chat alone, leaving the bot's semantic history", async () => {
    await setMode(alice, "private");
    await say((await chatOf(alice))!, alice, "aliceclears this");
    await say((await chatOf(bob))!, bob, "bobkeeps this");
    memoryProviders.resolve.mockClear();
    await as(alice).threads.clear({ botId });
    expect(await texts(alice)).toEqual([]);
    expect(await texts(bob)).toContain("bobkeeps this");
    expect(memoryProviders.resolve).not.toHaveBeenCalled();
    await setMode(alice, "shared");
    expect(await texts(alice)).toContain("shared kickoff");
  });

  it("refuses a send, call turn, card answer or upload from a private chat the bot has since left for shared", async () => {
    await setMode(alice, "private");
    const privateChat = (await chatOf(bob))!;
    await setMode(alice, "shared");
    const moved = { code: "CHAT_MOVED", message: "This chat changed. Open it again to send." };
    await expect(
      as(bob).threads.send({ botId, text: "meant privately", expectedThreadId: privateChat }),
    ).rejects.toMatchObject(moved);
    await expect(
      as(bob).threads.followUp({ botId, text: "said on a call", expectedThreadId: privateChat }),
    ).rejects.toMatchObject(moved);
    await expect(
      as(bob).threads.answer({
        botId,
        runId: `run-${suffix}`,
        messageId: `message-${suffix}`,
        answer: "yes",
        expectedThreadId: privateChat,
      }),
    ).rejects.toMatchObject(moved);
    await expect(
      as(bob).artifacts.create({
        botId,
        name: "private.txt",
        mimeType: "text/plain",
        contentBase64: "aGk=",
        expectedThreadId: privateChat,
      }),
    ).rejects.toMatchObject(moved);
    await expect(
      as(bob).artifacts.markUp({
        botId,
        artifactId: `artifact-${suffix}`,
        marks: [{ kind: "pin", at: [0.5, 0.5] }],
        clientNonce: `marked-${suffix}`,
        expectedThreadId: privateChat,
      }),
    ).rejects.toMatchObject(moved);
    await expect(
      as(bob).scratchpad.create({ botId, title: "private plan", conversationMode: "private" }),
    ).rejects.toMatchObject(moved);
    expect(await as(carol).scratchpad.list({ botId })).not.toContainEqual(
      expect.objectContaining({ title: "private plan" }),
    );
    expect(await texts(bob)).not.toContain("meant privately");
  });

  it("refuses a private upload when the bot turns shared while its bytes are stored", async () => {
    await setMode(alice, "private");
    duringPut = () =>
      system.bot.update({ where: { id: botId }, data: { conversationMode: "shared" } });
    store.remove.mockClear();
    try {
      await expect(
        as(bob).artifacts.create({
          botId,
          name: "mid-switch.txt",
          mimeType: "text/plain",
          contentBase64: "aGk=",
        }),
      ).rejects.toMatchObject({ code: "CHAT_MOVED" });
    } finally {
      duringPut = undefined;
    }
    expect(store.remove).toHaveBeenCalledWith(`stored-${suffix}`, expect.anything());
    await expect(
      system.artifact.count({ where: { storageKey: `stored-${suffix}` } }),
    ).resolves.toBe(0);
  });

  it("refuses an upload checked against a private chat once the bot has turned shared", async () => {
    await setMode(alice, "private");
    const bobChat = await chatOf(bob);
    await setMode(alice, "shared");
    store.remove.mockClear();
    await expect(
      runAsTenant(actor(bob), () =>
        createOwnedArtifact({ prisma: db, artifacts: store as never }, actor(bob), {
          botId,
          name: "after-check.txt",
          mimeType: "text/plain",
          contentBase64: "aGk=",
          expectedThreadId: bobChat,
        }),
      ),
    ).rejects.toBeInstanceOf(ChatMovedError);
    expect(store.remove).toHaveBeenCalledWith(`stored-${suffix}`, expect.anything());
  });

  it("keeps a routine's runs from its creator's private chat out of others' history", async () => {
    const routine = await system.routine.create({
      data: {
        spaceId,
        botId,
        threadId: sharedThreadId,
        userId: alice,
        name: "Digest",
        prompt: "Sum up",
        crons: [],
      },
    });
    await setMode(alice, "private");
    const aliceChat = (await chatOf(alice))!;
    const task = await system.task.create({
      data: {
        spaceId,
        userId: alice,
        botId,
        threadId: aliceChat,
        prompt: "Sum up",
        status: "completed",
      },
    });
    const run = await system.run.create({
      data: {
        spaceId,
        userId: alice,
        botId,
        threadId: aliceChat,
        taskId: task.id,
        routineId: routine.id,
        status: "completed",
        trigger: "routine",
      },
    });
    await setMode(alice, "shared");
    const runs = async (userId: string) =>
      (await as(userId).routines.history({ routineId: routine.id })).runs.length;
    expect(await runs(alice)).toBe(1);
    expect(await runs(bob)).toBe(0);

    // Still waiting on its creator's answer in their private chat: nobody else sees it running.
    await system.run.update({ where: { id: run.id }, data: { status: "waiting_input" } });
    const activeRunOf = async (userId: string) =>
      (await as(userId).routines.list({ botId, includeActiveRuns: true })).find(
        (row) => row.id === routine.id,
      )?.activeRunId;
    expect(await activeRunOf(alice)).toBe(run.id);
    expect(await activeRunOf(bob)).toBeUndefined();
    await system.run.update({ where: { id: run.id }, data: { status: "cancelled" } });
  });

  it("deletes every member's private files with the bot", async () => {
    const removedBotId = `private-removed-${suffix}`;
    await system.bot.create({
      data: { id: removedBotId, spaceId, userId: alice, name: "Temp", color: "#000" },
    });
    await system.thread.create({ data: { spaceId, botId: removedBotId, userId: alice } });
    await setModeOf(alice, removedBotId, "private");
    const keys = [bob, carol].map((member) => `fake/${suffix}/${member}-temp.pdf`);
    for (const member of [bob, carol])
      await fileRow(`${member}-temp.pdf`, member, member, removedBotId);
    await as(alice).bots.remove({ botId: removedBotId });
    expect(await system.artifact.count({ where: { storageKey: { in: keys } } })).toBe(0);
  });

  it("pauses every member's private routines with the bot and stops their wakeups on removal", async () => {
    const archivedBotId = `private-archived-${suffix}`;
    await system.bot.create({
      data: { id: archivedBotId, spaceId, userId: alice, name: "Paused", color: "#000" },
    });
    await system.thread.create({ data: { spaceId, botId: archivedBotId, userId: alice } });
    await setModeOf(alice, archivedBotId, "private");
    const routineOf = async (userId: string) =>
      (
        await as(userId).routines.create({
          botId: archivedBotId,
          name: `${userId} daily`,
          prompt: "Read notes",
          crons: ["0 9 * * *"],
          active: true,
        })
      ).id;
    const own = await routineOf(alice);
    const others = [await routineOf(bob), await routineOf(carol)];
    const states = async () =>
      Object.fromEntries(
        (
          await system.routine.findMany({
            where: { botId: archivedBotId },
            select: { id: true, active: true, resumeOnRestore: true },
          })
        ).map(({ id, active, resumeOnRestore }) => [id, { active, resumeOnRestore }]),
      );
    const paused = { active: false, resumeOnRestore: true };

    await as(alice).bots.archive({ botId: archivedBotId });
    expect(await states()).toEqual({ [own]: paused, [others[0]!]: paused, [others[1]!]: paused });

    // Restoring turns back on the restorer's own routines; each member turns on theirs.
    await as(alice).bots.restore({ botId: archivedBotId });
    expect(await states()).toEqual({
      [own]: { active: true, resumeOnRestore: false },
      [others[0]!]: paused,
      [others[1]!]: paused,
    });

    jobs.cancel.mockClear();
    await as(alice).bots.remove({ botId: archivedBotId });
    for (const id of [own, ...others]) expect(jobs.cancel).toHaveBeenCalledWith(routineJobKey(id));
    expect(await system.routine.count({ where: { botId: archivedBotId } })).toBe(0);
  });

  it("counts members' hidden private routines toward bot-wide routine rules", async () => {
    const limitBotId = `private-limit-${suffix}`;
    await system.bot.create({
      data: { id: limitBotId, spaceId, userId: alice, name: "Limits", color: "#000" },
    });
    const thread = await system.thread.create({
      data: { spaceId, botId: limitBotId, userId: alice },
    });
    await system.routine.createMany({
      data: Array.from({ length: MAX_ACTIVE_ROUTINES_PER_BOT }, (_, index) => ({
        spaceId,
        botId: limitBotId,
        userId: bob,
        memberUserId: bob,
        name: `bob ${index}`,
        prompt: "p",
        crons: ["0 9 * * *"],
        active: true,
        webhookEnabled: index === 0,
      })),
    });

    await runAsTenant(actor(alice), async () => {
      expect(await db.routine.count({ where: { botId: limitBotId } })).toBe(0);
      expect(await botsWithEventRoutines(db, [limitBotId])).toEqual(new Set([limitBotId]));
      expect(
        await scheduleCreateError(
          { prisma: db },
          {
            spaceId,
            botId: limitBotId,
            userId: alice,
            threadId: thread.id,
            ...scheduleCreateFields({ name: "alice daily", prompt: "p", cron: "0 9 * * *" }),
          },
        ),
      ).toContain(`${MAX_ACTIVE_ROUTINES_PER_BOT} active routines`);
    });
  });

  it("hands none of a removed member's private chat or memory to the owner", async () => {
    await setMode(alice, "private");
    const bobChat = (await chatOf(bob))!;
    await say(bobChat, bob, "bobdeparting notes");
    await system.memberMemoryDocument.create({
      data: { spaceId, botId, memberUserId: bob, path: "MEMORY.md", content: "bobmemory" },
    });
    const bobRoutine = await as(bob).routines.create({
      botId,
      name: "Departing",
      prompt: "Read notes",
      crons: ["0 9 * * *"],
    });
    await runAsTenant(actor(alice), () =>
      removeSpaceMember(
        { prisma: db, jobs: { enqueueManyIn: async () => undefined } },
        { spaceId, userId: alice, memberUserId: bob },
      ),
    );
    expect(
      await system.routine.findUniqueOrThrow({
        where: { id: bobRoutine.id },
        select: { userId: true, memberUserId: true, active: true },
      }),
    ).toEqual({ userId: bob, memberUserId: bob, active: false });
    const thread = await system.thread.findUniqueOrThrow({
      where: { id: bobChat },
      select: { userId: true, memberUserId: true },
    });
    expect(thread).toEqual({ userId: bob, memberUserId: bob });
    expect(await chatOf(alice)).not.toBe(bobChat);
    expect(await finds(alice, "bobdeparting")).toBe(false);
    expect(await texts(alice)).not.toContain("bobdeparting notes");
    const aliceMemory = await as(alice).memory.list({ botId, scope: "member" });
    expect(aliceMemory.map((doc) => doc.content).join("\n")).not.toContain("bobmemory");
  });

  it("attaches a member's private file only in their own private chat", async () => {
    await setMode(alice, "private");
    const file = await fileRow("bob-attach.pdf", bob, bob);
    const attach = () =>
      runAsTenant(actor(bob), async () => {
        const bot = await createRepos(db).getBot(actor(bob), botId);
        return resolveSendAttachments(
          { prisma: db },
          actor(bob),
          botId,
          [file.id],
          bot.thread?.memberUserId ?? null,
        );
      });
    await expect(attach()).resolves.toMatchObject({ artifacts: [{ id: file.id }] });
    await setMode(alice, "shared");
    await expect(attach()).rejects.toBeInstanceOf(IsolationError);
    await expect(
      runAsTenant(actor(bob), () =>
        resolveGroupSendAttachments(
          { prisma: db },
          actor(bob),
          `no-group-${suffix}`,
          [botId],
          [file.id],
        ),
      ),
    ).rejects.toBeInstanceOf(IsolationError);
  });

  it("links a file search hit to a message in the chat the member sees now", async () => {
    await setMode(alice, "shared");
    const file = await fileRow("zebrafile.pdf", alice, null);
    const shared = await say(sharedThreadId, alice, "shared copy", file);
    await setMode(alice, "private");
    const aliceChat = (await chatOf(alice))!;
    const own = await say(aliceChat, alice, "private copy", file);
    const hit = async () =>
      (await as(alice).search.query({ q: "zebrafile" })).hits.find((found) => found.kind === "file")
        ?.messageId;
    expect(await hit()).toBe(own.id);
    await setMode(alice, "shared");
    expect(await hit()).toBe(shared.id);
  });
});
