import { randomBytes } from "node:crypto";
import type { MessageBlock } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  createSpaceEventPruner,
  createThreadEvents,
  recordSpaceEvent,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { emitSpaceEvent } from "./space-events.js";

// The runtime login applies row-level security as a deployment does; the owner login seeds.
const runtimeUrl = process.env.DATABASE_URL;
const migrationUrl = process.env.DATABASE_MIGRATION_URL;
const enabled =
  process.env.VERIFY_DATABASE && runtimeUrl && migrationUrl && runtimeUrl !== migrationUrl;

describe.skipIf(!enabled)("agent events (PostgreSQL)", () => {
  const suffix = randomBytes(4).toString("hex");
  const organizationId = `events-org-${suffix}`;
  const spaceId = `events-space-${suffix}`;
  const alice = `events-alice-${suffix}`;
  const bob = `events-bob-${suffix}`;
  const sender = `events-sender-${suffix}`;
  const listener = `events-listener-${suffix}`;
  const bobBot = `events-bob-bot-${suffix}`;
  const topic = "beta.disk.measured";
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
  const emit = (input: { topic: unknown; data: unknown; effectKey?: string }, source?: string) =>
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
    // Another member's routine, written past the API that refuses it, still hears nothing.
    await listen(bobBot, bob, "Eavesdrop");

    const sent = await emit({
      topic: "Beta.Disk.Measured",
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
    expect(text).toContain(`[Agent Event: sysadmin.${topic} from "Sysadmin"]`);
    expect(await deliveries(bobBot)).toEqual([]);
    expect(jobs.enqueueIn).toHaveBeenCalledTimes(1);
    expect(jobs.cancel).toHaveBeenCalledWith(expect.stringContaining("space_event.deliver:"));

    // The same tool call replayed sends nothing new.
    expect(await emit({ topic, data: { status: "full" }, effectKey: "k1" })).toMatchObject({
      ok: true,
      replayed: true,
    });
    expect(await deliveries(listener)).toHaveLength(1);
    expect(await system.spaceEvent.count({ where: { spaceId } })).toBe(1);

    // A run started by that delivery sends one step further down the chain.
    await emit({ topic, data: { status: "ok" }, effectKey: "k2" }, delivered!.id);
    const chained = await system.spaceEvent.findFirstOrThrow({
      where: { spaceId, effectKey: "k2" },
    });
    expect(chained.hop).toBe(2);
    expect(chained.payload).toEqual({ status: "ok" });
  });

  it("names each agent's events with a prefix from its name, unique in the Space", async () => {
    // The first agent to send took the plain prefix; another member's namesake gets the next.
    expect((await system.bot.findUniqueOrThrow({ where: { id: sender } })).eventPrefix).toBe(
      "sysadmin",
    );
    const twin = `events-twin-${suffix}`;
    await system.bot.create({
      data: { id: twin, spaceId, userId: bob, name: "SysAdmin!", color: "#000" },
    });
    const sent = (botId: string, userId: string) =>
      runAsTenant(actor(userId), () =>
        recordSpaceEvent(
          db,
          { spaceId, botId, userId, topic, payload: {}, hop: 1 },
          { perMinute: 1_000 },
        ),
      );
    expect(await sent(twin, bob)).toMatchObject({ ok: true, event: { prefix: "sysadmin_2" } });
    // A rename keeps the prefix, so listeners and history keep their names.
    await system.bot.update({ where: { id: sender }, data: { name: "Ops" } });
    expect(await sent(sender, alice)).toMatchObject({ ok: true, event: { prefix: "sysadmin" } });
    await system.bot.update({ where: { id: sender }, data: { name: "Sysadmin" } });
    await system.bot.delete({ where: { id: twin } });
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
      { topic: "rakazo.disk.measured", data: {} },
      { topic: "beta.disk-space.measured", data: {} },
      { topic, data: "full" },
      { topic, data: { log: "x".repeat(17 * 1024) } },
    ]) {
      expect(await emit(input)).toHaveProperty("error");
    }
    expect(await system.spaceEvent.count({ where: { spaceId } })).toBe(before);
  });

  it("limits a Space's events per minute and shows them only to their sender's owner", async () => {
    const count = await system.spaceEvent.count({ where: { spaceId } });
    const limited = (perMinute: number) =>
      runAsTenant(actor(alice), () =>
        recordSpaceEvent(
          db,
          { spaceId, botId: sender, userId: alice, topic, payload: {}, hop: 1 },
          { perMinute },
        ),
      );
    expect(await limited(count + 1)).toMatchObject({ ok: true });
    expect(await limited(count + 1)).toEqual({ ok: false, reason: "rate_limited" });

    const seen = (userId: string) =>
      runAsTenant(actor(userId), () => db.spaceEvent.count({ where: { spaceId } }));
    expect(await seen(alice)).toBe(count + 1);
    expect(await seen(bob)).toBe(0);
  });

  it("prunes events older than the retention window", async () => {
    const old = await system.spaceEvent.create({
      data: {
        spaceId,
        botId: sender,
        userId: alice,
        prefix: "sysadmin",
        topic,
        payload: {},
        hop: 1,
        createdAt: new Date(Date.now() - 3 * 86_400_000),
      },
    });
    const kept = (await system.spaceEvent.count({ where: { spaceId } })) - 1;
    await createSpaceEventPruner(db, 2)();
    expect(await system.spaceEvent.findUnique({ where: { id: old.id } })).toBeNull();
    expect(await system.spaceEvent.count({ where: { spaceId } })).toBe(kept);
  });
});
