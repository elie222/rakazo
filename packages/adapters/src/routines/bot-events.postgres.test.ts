import { randomBytes } from "node:crypto";
import type { MessageBlock } from "@rakazo/contracts";

import type { PrismaClient } from "@rakazo/db";
import { asSystem, createDb, createThreadEvents, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { InMemoryJobQueue } from "../runs/wakeups/in-memory-job-queue.js";
import { routineEventsFor } from "../tools/schedule/schedule-events.js";
import {
  createScheduleFromTool,
  listSchedulesFromTool,
  updateScheduleFromTool,
} from "../tools/schedule-tools.js";
import { emitSpaceEvent } from "./bot-events.js";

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
  const jobs = { enqueue: vi.fn() };
  const actor = (userId: string) => ({
    spaceId,
    userId,
    email: `${userId}@rakazo.test`,
    isDeploymentOwner: false,
  });
  const run = {
    id: `events-run-${suffix}`,
    spaceId,
    userId: alice,
    botId: sender,
    trigger: "user",
    routineId: null,
  };
  const emit = (input: { topic: unknown; data: unknown; effectKey: string }) =>
    runAsTenant(actor(alice), () =>
      emitSpaceEvent({ prisma: db, events: createThreadEvents(db), jobs }, run, {
        ...input,
        privateChat: false,
      }),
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

  it("creates, lists and edits an event-only routine through the schedule tools", async () => {
    await runAsTenant(actor(alice), async () => {
      const deps = { prisma: db, events: createThreadEvents(db), jobs: new InMemoryJobQueue() };
      const target = { spaceId, botId: listener, userId: alice, threadId: threads[listener]! };
      const on = {
        bots: [{ botId: sender, topic: "system.load.measured", where: { status: ["high"] } }],
      };
      const created = await createScheduleFromTool(deps, {
        ...target,
        name: "Load",
        prompt: "Report",
        schedule: {},
        timezone: "UTC",
        on,
      });
      if ("error" in created) throw new Error(created.error);
      expect(created).toMatchObject({ on, nextRunAt: null });
      const update = await updateScheduleFromTool(deps, {
        ...target,
        routineId: created.routineId,
        schedule: {},
        name: "CPU load",
      });
      expect(update).toMatchObject({ ok: true });
      const list = await listSchedulesFromTool(deps, target);
      expect(list.routines).toContainEqual(expect.objectContaining({ name: "CPU load", on }));
      await deps.jobs.close();
    });
  });

  it("validates subscriptions against both owners before saving", async () => {
    const subscribe = (botId: string, source: string) =>
      runAsTenant(actor(alice), () =>
        routineEventsFor(
          { prisma: db },
          {
            spaceId,
            userId: alice,
            botId,
            oneShot: false,
            on: { bots: [{ botId: source, topic }] },
          },
        ),
      );
    expect(await subscribe(listener, sender)).toMatchObject({
      events: { spaceEvents: [{ botId: sender, topic }] },
    });
    expect(await subscribe(listener, bobBot)).toHaveProperty("error");
    expect(await subscribe(bobBot, sender)).toHaveProperty("error");
    expect(await subscribe(listener, listener)).toHaveProperty("error");
  });
  it("delivers once to the sender owner's matching routines, even after a replay", async () => {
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

    expect(sent).toEqual({ ok: true, delivered: 2 });
    await emit({ topic, data: { status: "full" }, effectKey: "k1" });
    await emit({ topic: "other.disk.measured", data: { status: "full" }, effectKey: "k2" });
    const messages = await deliveries(listener);
    expect(messages).toHaveLength(1);
    const text = JSON.stringify(messages[0]?.blocks);
    expect(text).toContain(full.name);
    expect(text).not.toContain(fine.name);
    expect(text).toContain("status");
    expect(await deliveries(archivist)).toHaveLength(1);
    expect(await deliveries(bobBot)).toEqual([]);
    expect(
      await system.run.findMany({
        where: { sourceMessageId: messages[0]!.id },
        select: { trigger: true },
      }),
    ).toEqual([{ trigger: "webhook" }]);
  });
});
