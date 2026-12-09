import { randomBytes } from "node:crypto";
import { createRouterClient } from "@orpc/server";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, createDb, createThreadEvents } from "@rakazo/db";
import { MarkdownMemoryStore } from "@rakazo/memory";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

// The runtime login applies row-level security as a deployment does; the owner login seeds.
const runtimeUrl = process.env.DATABASE_URL;
const migrationUrl = process.env.DATABASE_MIGRATION_URL;
const enabled =
  process.env.VERIFY_DATABASE && runtimeUrl && migrationUrl && runtimeUrl !== migrationUrl;

describe.skipIf(!enabled)("agent event triggers (API, PostgreSQL)", () => {
  const suffix = randomBytes(4).toString("hex");
  const organizationId = `trigger-org-${suffix}`;
  const spaceId = `trigger-space-${suffix}`;
  const alice = `trigger-alice-${suffix}`;
  const bob = `trigger-bob-${suffix}`;
  const sender = `trigger-sender-${suffix}`;
  const listener = `trigger-listener-${suffix}`;
  const bobBot = `trigger-bob-bot-${suffix}`;
  const topic = "beta.disk.measured";
  let owner: ReturnType<typeof createDb>;
  let app: ReturnType<typeof createDb>;
  let system: PrismaClient;
  const jobs = {
    cancel: vi.fn(),
    enqueue: vi.fn(),
    enqueueIn: vi.fn(),
    enqueueManyIn: vi.fn(),
    cancelIn: vi.fn(),
    close: vi.fn(),
  };
  const as = (userId: string) =>
    createRouterClient(
      createRouter({
        prisma: app.prisma,
        env: {},
        events: createThreadEvents(app.prisma),
        memory: new MarkdownMemoryStore(app.prisma),
        jobs,
        memoryProviders: { resolve: vi.fn(async () => null) },
      } as unknown as RouterDeps),
      {
        context: {
          actor: { spaceId, userId, email: `${userId}@rakazo.test`, isDeploymentOwner: false },
        },
      },
    );
  const create = (userId: string, botId: string, listenTo: string) =>
    as(userId).routines.create({
      botId,
      name: "On disk",
      prompt: "Report the disk",
      crons: [],
      spaceEvents: [{ botId: listenTo, topic, where: { status: ["full"] } }],
    });

  beforeAll(async () => {
    owner = createDb(migrationUrl!);
    app = createDb(runtimeUrl!, { poolMax: 4 });
    system = asSystem(owner.prisma);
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
      await system.thread.create({ data: { spaceId, botId: id, userId } });
    }
    await system.spaceEvent.create({
      data: {
        spaceId,
        botId: sender,
        userId: alice,
        prefix: "sysadmin",
        topic,
        payload: {},
        hop: 1,
      },
    });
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

  it("lets a bot's creator listen to their own bots' events and no one else's", async () => {
    const routine = await create(alice, listener, sender);
    expect(routine.spaceEvents).toEqual([{ botId: sender, topic, where: { status: ["full"] } }]);
    await expect(create(bob, bobBot, sender)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(create(bob, listener, sender)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      as(bob).routines.update({
        routineId: routine.id,
        spaceEvents: [{ botId: bobBot, topic }],
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const updated = await as(alice).routines.update({
      routineId: routine.id,
      spaceEvents: [],
      crons: ["0 9 * * *"],
    });
    expect(updated.spaceEvents).toEqual([]);
  });

  it("lists only the viewer's own bots and the topics they sent", async () => {
    expect(await as(alice).routines.spaceEventSources({ botId: listener })).toEqual([
      { botId: listener, name: "Reporter", prefix: null, topics: [] },
      { botId: sender, name: "Sysadmin", prefix: null, topics: [topic] },
    ]);
    expect(await as(bob).routines.spaceEventSources({ botId: listener })).toEqual([]);
    expect(await as(bob).routines.spaceEventSources({ botId: bobBot })).toEqual([
      { botId: bobBot, name: "Snoop", prefix: null, topics: [] },
    ]);
  });
});
