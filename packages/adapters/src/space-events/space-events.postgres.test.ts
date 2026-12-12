import { randomBytes } from "node:crypto";
import type { MessageBlock } from "@rakazo/contracts";
import { INBOUND_ROUTINE_MAX } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  createSpaceEventPruner,
  createThreadEvents,
  recordSpaceEvent,
  runAsTenant,
  SpacePausedError,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { botsWithEventRoutines } from "../routines/routine-owner-computer.js";
import { deliverSpaceEvent, emitSpaceEvent } from "./space-events.js";

// The runtime login applies row-level security as a deployment does; the owner login seeds.
const runtimeUrl = process.env.DATABASE_URL;
const migrationUrl = process.env.DATABASE_MIGRATION_URL;
const enabled =
  process.env.VERIFY_DATABASE && runtimeUrl && migrationUrl && runtimeUrl !== migrationUrl;

describe.skipIf(!enabled)("bot events (PostgreSQL)", () => {
  const suffix = randomBytes(4).toString("hex");
  const organizationId = `events-org-${suffix}`;
  const spaceId = `events-space-${suffix}`;
  const alice = `events-alice-${suffix}`;
  const bob = `events-bob-${suffix}`;
  const sender = `events-sender-${suffix}`;
  const listener = `events-listener-${suffix}`;
  const bobBot = `events-bob-bot-${suffix}`;
  const archivist = `events-archivist-${suffix}`;
  const topic = "server.disk.measured";
  let owner: ReturnType<typeof createDb>;
  let app: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let db: PrismaClient;
  const threads: Record<string, string> = {};
  const jobs = { enqueue: vi.fn(), enqueueIn: vi.fn(), cancel: vi.fn() };
  const actor = (userId: string) => ({
    spaceId,
    userId,
    email: `${userId}@rakazo.test`,
    isDeploymentOwner: false,
  });
  const run = (sourceMessageId: string | null = null) => ({
    id: `events-run-${suffix}`,
    spaceId,
    userId: alice,
    botId: sender,
    sourceMessageId,
  });
  const emit = (
    input: { topic: unknown; data: unknown; effectKey?: string; privateChat?: boolean },
    source?: string,
  ) =>
    runAsTenant(actor(alice), () =>
      emitSpaceEvent({ prisma: db, events: createThreadEvents(db), jobs }, run(source), input),
    );
  const deliveries = async (botId: string) =>
    (
      await system.message.findMany({
        where: { threadId: threads[botId] },
        orderBy: { createdAt: "asc" },
      })
    ).filter((message) =>
      (message.blocks as MessageBlock[]).some((block) => block.kind === "delivery"),
    );
  const listen = (botId: string, userId: string, name: string, where?: object) =>
    system.routine.create({
      data: {
        spaceId,
        botId,
        userId,
        threadId: threads[botId],
        name,
        prompt: `${name} prompt`,
        crons: [],
        active: true,
        spaceEvents: [{ botId: sender, topic, ...(where ? { where } : {}) }],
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
    ] as const) {
      await system.spaceMember.upsert({
        where: { spaceId_userId: { spaceId, userId } },
        create: { id: `${userId}-space`, spaceId, organizationId, userId, role, createdAt },
        update: { role },
      });
    }
    for (const [id, userId, name] of [
      [sender, alice, "Sysadmin"],
      [listener, alice, "Reporter"],
      [bobBot, bob, "Snoop"],
      [archivist, alice, "Archivist"],
    ] as const) {
      await system.bot.create({ data: { id, spaceId, userId, name, color: "#000" } });
      threads[id] = (await system.thread.create({ data: { spaceId, botId: id, userId } })).id;
    }
  });

  afterAll(async () => {
    if (!owner) return;
    await system.space.deleteMany({ where: { id: spaceId } });
    await system.user.deleteMany({ where: { id: { in: [alice, bob] } } });
    await system.organization.deleteMany({ where: { id: organizationId } });
    await owner.prisma.$disconnect();
    await owner.pool.end();
    await app.prisma.$disconnect();
    await app.pool.end();
  });

  it("delivers once to the sender owner's matching routines, carrying the chain's hop", async () => {
    const full = await listen(listener, alice, "Disk full", { status: ["full"] });
    const fine = await listen(listener, alice, "Disk fine", { status: ["ok"] });
    await listen(archivist, alice, "Archive");
    // Another member's routine, written past the API that refuses it, still hears nothing.
    await listen(bobBot, bob, "Eavesdrop");

    const sent = await emit({
      topic: "Server.Disk.Measured",
      data: { status: "full" },
      effectKey: "k1",
    });
    expect(sent).toEqual({ ok: true, event: `sysadmin.${topic}` });
    const [delivered, ...extra] = await deliveries(listener);
    expect(extra).toEqual([]);
    const blocks = delivered!.blocks as MessageBlock[];
    expect(blocks).toContainEqual({ kind: "delivery", hop: 1 });
    const text = blocks.flatMap((block) => (block.kind === "text" ? [block.text] : [])).join("");
    expect(text).toContain(`Run routine "${full.name}"`);
    expect(text).not.toContain(fine.name);
    expect(text).toContain(`[Bot Event: sysadmin.${topic} from "Sysadmin"]`);
    expect(await deliveries(archivist)).toHaveLength(1);
    expect(await system.run.count({ where: { sourceMessageId: delivered!.id } })).toBe(1);
    expect(await deliveries(bobBot)).toEqual([]);
    expect(jobs.enqueueIn).toHaveBeenCalledTimes(1);
    expect(jobs.cancel).toHaveBeenCalledWith(expect.stringContaining("space_event.deliver:"));

    expect(await emit({ topic, data: { status: "full" }, effectKey: "k1" })).toMatchObject({
      ok: true,
      replayed: true,
    });
    expect(await deliveries(listener)).toHaveLength(1);
    expect(await system.spaceEvent.count({ where: { spaceId } })).toBe(1);

    await emit({ topic, data: { status: "ok" }, effectKey: "k2" }, delivered!.id);
    const chained = await system.spaceEvent.findFirstOrThrow({
      where: { spaceId, effectKey: "k2" },
    });
    expect(chained).toMatchObject({
      botId: sender,
      userId: alice,
      prefix: "sysadmin",
      runId: run().id,
      hop: 2,
      payload: { status: "ok" },
    });
  });

  it("names each bot's events with a prefix from its name, unique in the Space", async () => {
    const sent = (botId: string, userId: string) =>
      runAsTenant(actor(userId), () =>
        recordSpaceEvent(
          db,
          { spaceId, botId, userId, topic, payload: {}, hop: 1 },
          { perMinute: 1_000 },
        ),
      );
    expect(await sent(sender, alice)).toMatchObject({ ok: true, event: { prefix: "sysadmin" } });
    const twin = `events-twin-${suffix}`;
    await system.bot.create({
      data: { id: twin, spaceId, userId: bob, name: "SysAdmin!", color: "#000" },
    });
    expect(await sent(twin, bob)).toMatchObject({ ok: true, event: { prefix: "sysadmin_2" } });
    await system.bot.update({ where: { id: sender }, data: { name: "Ops" } });
    expect(await sent(sender, alice)).toMatchObject({ ok: true, event: { prefix: "sysadmin" } });
    await system.bot.update({ where: { id: sender }, data: { name: "Sysadmin" } });
    await system.bot.delete({ where: { id: twin } });
  });

  it("keeps each bot's sent topics newest first, once each", async () => {
    const send = (sentTopic: string) =>
      runAsTenant(actor(alice), () =>
        recordSpaceEvent(
          db,
          { spaceId, botId: sender, userId: alice, topic: sentTopic, payload: {}, hop: 1 },
          { perMinute: 1_000 },
        ),
      );
    await send(topic);
    await send("server.disk.cleaned");
    await send(topic);
    expect((await system.bot.findUniqueOrThrow({ where: { id: sender } })).eventTopics).toEqual([
      topic,
      "server.disk.cleaned",
    ]);
  });

  it("leaves a failed delivery to the backup job, which delivers it once", async () => {
    const missedTopic = "server.backup.missed";
    await system.routine.create({
      data: {
        spaceId,
        botId: listener,
        userId: alice,
        threadId: threads[listener],
        name: "Backup missed",
        prompt: "Backup missed prompt",
        crons: [],
        active: true,
        spaceEvents: [{ botId: sender, topic: missedTopic }],
      },
    });
    const failing = {
      sendUserMessage: vi.fn(async () => {
        throw new Error("process stopped");
      }),
      notify: vi.fn(async () => {}),
    };
    jobs.enqueue.mockClear();
    const sent = await runAsTenant(actor(alice), () =>
      emitSpaceEvent({ prisma: db, events: failing, jobs }, run(), {
        topic: missedTopic,
        data: {},
        effectKey: "missed",
      }),
    );
    expect(sent).toMatchObject({ ok: true });
    const event = await system.spaceEvent.findFirstOrThrow({
      where: { spaceId, effectKey: "missed" },
    });
    expect(jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: "space_event.deliver", payload: { eventId: event.id } }),
    );
    const before = (await deliveries(listener)).length;
    const backup = { prisma: db, events: createThreadEvents(db), jobs };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await runAsTenant(actor(alice), () => deliverSpaceEvent(backup, event.id));
    }
    expect(await deliveries(listener)).toHaveLength(before + 1);
  });

  it("delivers nothing once the sender was archived, changed hands or its owner was deactivated", async () => {
    const failing = {
      sendUserMessage: vi.fn(async () => {
        throw new Error("process stopped");
      }),
      notify: vi.fn(async () => {}),
    };
    await runAsTenant(actor(alice), () =>
      emitSpaceEvent({ prisma: db, events: failing, jobs }, run(), {
        topic,
        data: { status: "full" },
        effectKey: "held",
      }),
    );
    const event = await system.spaceEvent.findFirstOrThrow({
      where: { spaceId, effectKey: "held" },
    });
    const backup = { prisma: db, events: createThreadEvents(db), jobs };
    const deliver = () => runAsTenant(actor(alice), () => deliverSpaceEvent(backup, event.id));
    const before = (await deliveries(listener)).length;

    await system.bot.update({ where: { id: sender }, data: { archivedAt: new Date() } });
    await deliver();
    await system.bot.update({ where: { id: sender }, data: { archivedAt: null } });
    await system.bot.update({ where: { id: sender }, data: { userId: bob } });
    await deliver();
    await system.bot.update({ where: { id: sender }, data: { userId: alice } });
    await system.user.update({ where: { id: alice }, data: { deactivatedAt: new Date() } });
    await deliver();
    await system.user.update({ where: { id: alice }, data: { deactivatedAt: null } });
    expect(await deliveries(listener)).toHaveLength(before);

    await deliver();
    expect(await deliveries(listener)).toHaveLength(before + 1);
  });

  it("keeps a bot that listens for events off its owner's computer", async () => {
    await listen(listener, alice, "Computer check");
    await system.routine.create({
      data: {
        spaceId,
        botId: sender,
        userId: alice,
        threadId: threads[sender],
        name: "Morning check",
        prompt: "Morning check prompt",
        crons: ["0 9 * * *"],
        active: true,
      },
    });
    expect(
      await runAsTenant(actor(alice), () => botsWithEventRoutines(db, [listener, sender])),
    ).toEqual(new Set([listener]));
  });

  it("starts at most the inbound routine limit on one bot", async () => {
    const capTopic = "server.cap.checked";
    for (let n = 0; n <= INBOUND_ROUTINE_MAX; n += 1) {
      await system.routine.create({
        data: {
          spaceId,
          botId: archivist,
          userId: alice,
          threadId: threads[archivist],
          name: `Cap ${n}`,
          prompt: `Cap ${n} prompt`,
          crons: [],
          active: true,
          spaceEvents: [{ botId: sender, topic: capTopic }],
        },
      });
    }
    await emit({ topic: capTopic, data: {}, effectKey: "cap" });
    const delivered = (await deliveries(archivist)).at(-1)!;
    const text = (delivered.blocks as MessageBlock[])
      .flatMap((block) => (block.kind === "text" ? [block.text] : []))
      .join("");
    expect(text.match(/Run routine "Cap \d"/g)).toHaveLength(INBOUND_ROUTINE_MAX);
  });

  it("holds an event sent while the Space is paused for the backup job", async () => {
    await system.space.update({ where: { id: spaceId }, data: { pausedAt: new Date() } });
    const before = (await deliveries(listener)).length;
    jobs.cancel.mockClear();
    expect(await emit({ topic, data: { status: "full" }, effectKey: "paused" })).toMatchObject({
      ok: true,
    });
    expect(await deliveries(listener)).toHaveLength(before);
    expect(jobs.cancel).not.toHaveBeenCalled();
    const event = await system.spaceEvent.findFirstOrThrow({
      where: { spaceId, effectKey: "paused" },
    });
    const backup = { prisma: db, events: createThreadEvents(db), jobs };
    await expect(
      runAsTenant(actor(alice), () => deliverSpaceEvent(backup, event.id)),
    ).rejects.toThrow(SpacePausedError);
    await system.space.update({ where: { id: spaceId }, data: { pausedAt: null } });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await runAsTenant(actor(alice), () => deliverSpaceEvent(backup, event.id));
    }
    expect(await deliveries(listener)).toHaveLength(before + 1);
  });

  it("gives namesakes sending at once different prefixes", async () => {
    const twins = [`events-twin-a-${suffix}`, `events-twin-b-${suffix}`];
    for (const id of twins) {
      await system.bot.create({
        data: { id, spaceId, userId: alice, name: "Twin", color: "#000" },
      });
    }
    const sent = await Promise.all(
      twins.map((botId) =>
        runAsTenant(actor(alice), () =>
          recordSpaceEvent(
            db,
            { spaceId, botId, userId: alice, topic, payload: {}, hop: 1 },
            { perMinute: 1_000 },
          ),
        ),
      ),
    );
    expect(sent.map((result) => (result.ok ? result.event.prefix : null)).sort()).toEqual([
      "twin",
      "twin_2",
    ]);
    await system.bot.deleteMany({ where: { id: { in: twins } } });
  });

  it("stops a chain of events after eight steps", async () => {
    const thread = threads[listener]!;
    const woken = await system.message.create({
      data: { threadId: thread, seq: 10_000, role: "user", blocks: [{ kind: "delivery", hop: 8 }] },
    });
    const before = await system.spaceEvent.count({ where: { spaceId } });
    expect(await emit({ topic, data: {}, effectKey: "deep" }, woken.id)).toHaveProperty("error");
    expect(await system.spaceEvent.count({ where: { spaceId } })).toBe(before);
  });

  it("refuses topics and data it can't carry, storing nothing", async () => {
    const before = await system.spaceEvent.count({ where: { spaceId } });
    for (const input of [
      { topic: "disk.measured", data: {} },
      { topic, data: "full" },
      { topic, data: { log: "x".repeat(17 * 1024) } },
    ]) {
      expect(await emit(input)).toHaveProperty("error");
    }
    expect(await system.spaceEvent.count({ where: { spaceId } })).toBe(before);
  });

  it("limits a Space's events per minute and shows them only to their sender's owner", async () => {
    const count = await system.spaceEvent.count({ where: { spaceId } });
    const now = new Date(Date.now() + 3_600_000);
    const limited = () =>
      runAsTenant(actor(alice), () =>
        recordSpaceEvent(
          db,
          { spaceId, botId: sender, userId: alice, topic, payload: {}, hop: 1 },
          { perMinute: 1, now },
        ),
      );
    expect(await limited()).toMatchObject({ ok: true });
    expect(await limited()).toEqual({ ok: false, reason: "rate_limited" });

    const seen = (userId: string) =>
      runAsTenant(actor(userId), () => db.spaceEvent.count({ where: { spaceId } }));
    expect(await seen(alice)).toBe(count + 1);
    expect(await seen(bob)).toBe(0);
  });

  it("delivers a private chat's event only to private bots and a shared chat's only to shared ones", async () => {
    const vault = `events-vault-${suffix}`;
    await system.bot.create({
      data: {
        id: vault,
        spaceId,
        userId: alice,
        name: "Vault",
        color: "#000",
        conversationMode: "private",
      },
    });
    threads[vault] = (
      await system.thread.create({ data: { spaceId, botId: vault, userId: alice } })
    ).id;
    await listen(vault, alice, "Vault");
    const shared = (await deliveries(listener)).length;
    const archived = (await deliveries(archivist)).length;

    await emit({ topic, data: { status: "full" }, effectKey: "private", privateChat: true });
    expect(await deliveries(listener)).toHaveLength(shared);
    expect(await deliveries(archivist)).toHaveLength(archived);
    expect(await deliveries(vault)).toEqual([]);
    const memberThread = await system.thread.findFirstOrThrow({
      where: { memberBotId: vault, memberUserId: alice },
    });
    expect(await system.message.count({ where: { threadId: memberThread.id, role: "user" } })).toBe(
      1,
    );

    await emit({ topic, data: { status: "full" }, effectKey: "from-shared" });
    expect(await deliveries(listener)).toHaveLength(shared + 1);
    expect(await deliveries(archivist)).toHaveLength(archived + 1);
    expect(await system.message.count({ where: { threadId: memberThread.id, role: "user" } })).toBe(
      1,
    );
  });

  it("prunes delivered events older than the retention window, keeping held ones until delivered", async () => {
    const old = (deliveredAt: Date | null) =>
      system.spaceEvent.create({
        data: {
          spaceId,
          botId: sender,
          userId: alice,
          prefix: "sysadmin",
          topic,
          payload: { status: "full" },
          hop: 1,
          deliveredAt,
          createdAt: new Date(Date.now() - 3 * 86_400_000),
        },
      });
    const delivered = await old(new Date());
    const kept = await system.spaceEvent.count({ where: { spaceId } });
    const held = await old(null);
    await createSpaceEventPruner(db, 2)();
    expect(await system.spaceEvent.findUnique({ where: { id: delivered.id } })).toBeNull();
    expect(await system.spaceEvent.findUnique({ where: { id: held.id } })).not.toBeNull();
    expect(await system.spaceEvent.count({ where: { spaceId } })).toBe(kept);

    const before = (await deliveries(listener)).length;
    const backup = { prisma: db, events: createThreadEvents(db), jobs };
    await runAsTenant(actor(alice), () => deliverSpaceEvent(backup, held.id));
    expect(await deliveries(listener)).toHaveLength(before + 1);
    await createSpaceEventPruner(db, 2)();
    expect(await system.spaceEvent.findUnique({ where: { id: held.id } })).toBeNull();
  });

  it("records who an event woke and why, and shows it once in each bot's chat", async () => {
    const cardTopic = "server.disk.carded";
    const listenFor = (botId: string, name: string, where?: object) =>
      system.routine.create({
        data: {
          spaceId,
          botId,
          userId: alice,
          threadId: threads[botId],
          name,
          prompt: `${name} prompt`,
          crons: [],
          active: true,
          spaceEvents: [{ botId: sender, topic: cardTopic, ...(where ? { where } : {}) }],
        },
      });
    const full = await listenFor(listener, "Card full", { status: ["full"] });
    const fine = await listenFor(listener, "Card fine", { status: ["ok"] });
    const all = await listenFor(archivist, "Card all");
    const task = await system.task.create({
      data: {
        spaceId,
        botId: sender,
        threadId: threads[sender]!,
        userId: alice,
        prompt: "measure",
        status: "running",
      },
    });
    await system.run.upsert({
      where: { id: run().id },
      create: {
        id: run().id,
        spaceId,
        botId: sender,
        threadId: threads[sender]!,
        taskId: task.id,
        userId: alice,
        status: "running",
        trigger: "routine",
      },
      update: {},
    });

    await emit({ topic: cardTopic, data: { status: "full" }, effectKey: "card" });
    const event = await system.spaceEvent.findFirstOrThrow({
      where: { spaceId, effectKey: "card" },
    });
    expect(event.deliveries).toEqual({
      fired: expect.arrayContaining([
        { botId: listener, routineId: full.id, where: { status: ["full"] } },
        { botId: archivist, routineId: all.id, where: null },
      ]),
      asleep: [{ botId: listener, routineId: fine.id, where: { status: ["ok"] } }],
    });
    const receipts = (botId: string) =>
      system.message.findMany({
        where: { threadId: threads[botId], clientNonce: { endsWith: `:${event.id}` } },
        select: { role: true, blocks: true },
      });
    const name = `sysadmin.${cardTopic}`;
    expect(await receipts(listener)).toEqual([
      {
        role: "system",
        blocks: [
          {
            kind: "bot_event_received",
            eventId: event.id,
            event: name,
            fromBotId: sender,
            fromBotName: "Sysadmin",
          },
        ],
      },
    ]);
    const [sent, ...extra] = await receipts(sender);
    expect(extra).toEqual([]);
    expect(sent?.blocks).toEqual([
      {
        kind: "bot_event_sent",
        eventId: event.id,
        event: name,
        toBots: expect.arrayContaining([
          { botId: listener, botName: "Reporter" },
          { botId: archivist, botName: "Archivist" },
        ]),
      },
    ]);

    // The backup job repeats a delivery; nobody is woken or told twice.
    await runAsTenant(actor(alice), () =>
      deliverSpaceEvent({ prisma: db, events: createThreadEvents(db), jobs }, event.id),
    );
    expect(await receipts(listener)).toHaveLength(1);
    expect(await receipts(sender)).toHaveLength(1);
  });
});
