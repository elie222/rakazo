import { randomBytes } from "node:crypto";
import { createRouterClient } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, createDb, createThreadEvents } from "@rakazo/db";
import { MarkdownMemoryStore } from "@rakazo/memory";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

// The runtime login applies row-level security as a deployment does; the owner login seeds.
const runtimeUrl = process.env.DATABASE_URL;
const migrationUrl = process.env.DATABASE_MIGRATION_URL;
const enabled =
  process.env.VERIFY_DATABASE && runtimeUrl && migrationUrl && runtimeUrl !== migrationUrl;

const PROMPT = "Summarize the example feed.";

describe.skipIf(!enabled)("Run now (API, PostgreSQL)", () => {
  const suffix = randomBytes(4).toString("hex");
  const organizationId = `run-now-org-${suffix}`;
  const spaceId = `run-now-space-${suffix}`;
  const botId = `run-now-bot-${suffix}`;
  const ada = `run-now-ada-${suffix}`;
  const bob = `run-now-bob-${suffix}`;
  let owner: ReturnType<typeof createDb>;
  let app: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let threadId: string;
  let routineId: string;

  const runNow = async (userId = ada, clientNonce?: string) => {
    const { routines } = createRouterClient(
      createRouter({
        prisma: app.prisma,
        env: {},
        events: createThreadEvents(app.prisma),
        memory: new MarkdownMemoryStore(app.prisma),
        jobs: { enqueue: vi.fn(), cancel: vi.fn() },
      } as unknown as RouterDeps),
      {
        context: {
          actor: {
            spaceId,
            userId,
            email: `${userId}@rakazo.test`,
            isDeploymentOwner: false,
          } satisfies Actor,
        },
      },
    );
    return (await routines.testRun({ routineId, clientNonce })).runId;
  };
  const runCount = () => system.run.count({ where: { routineId } });

  beforeAll(async () => {
    owner = createDb(migrationUrl!);
    app = createDb(runtimeUrl!, { poolMax: 4 });
    system = asSystem(owner.prisma);
    const createdAt = new Date();
    await system.organization.create({
      data: { id: organizationId, name: "Team", slug: organizationId, createdAt },
    });
    await system.space.create({ data: { id: spaceId, organizationId, name: "Team" } });
    for (const [userId, role] of [
      [ada, "owner"],
      [bob, "member"],
    ] as const) {
      await system.user.create({
        data: { id: userId, name: userId, email: `${userId}@rakazo.test`, emailVerified: true },
      });
      await system.member.create({
        data: { id: `${userId}-member`, organizationId, userId, role, createdAt },
      });
      await system.spaceMember.upsert({
        where: { spaceId_userId: { spaceId, userId } },
        create: { id: `${userId}-space`, spaceId, organizationId, userId, role, createdAt },
        update: { role },
      });
    }
    await system.bot.create({
      data: { id: botId, spaceId, userId: ada, name: "Scout", color: "#000" },
    });
    threadId = (await system.thread.create({ data: { spaceId, botId, userId: ada } })).id;
  });

  beforeEach(async () => {
    const routine = await system.routine.create({
      data: { spaceId, botId, userId: ada, name: "Digest", prompt: PROMPT, crons: ["0 9 * * 1"] },
    });
    routineId = routine.id;
  });

  afterAll(async () => {
    if (!owner) return;
    await system.space.deleteMany({ where: { id: spaceId } });
    await system.user.deleteMany({ where: { id: { in: [ada, bob] } } });
    await system.organization.deleteMany({ where: { id: organizationId } });
    await owner.prisma.$disconnect();
    await owner.pool.end();
    await app.prisma.$disconnect();
    await app.pool.end();
  });

  it("starts one run for nine presses in a row", async () => {
    const runIds = new Set<string>();
    for (let press = 0; press < 9; press += 1) runIds.add(await runNow());
    expect(await runCount()).toBe(1);
    expect(runIds.size).toBe(1);
  });

  it("starts one run for nine presses at once", async () => {
    const runIds = await Promise.all(Array.from({ length: 9 }, () => runNow()));
    expect(await runCount()).toBe(1);
    expect(new Set(runIds).size).toBe(1);
  });

  it.each(["completed", "waiting_input"])(
    "starts a new run once the earlier one is %s",
    async (status) => {
      const runId = await runNow();
      await system.run.update({ where: { id: runId }, data: { status } });
      expect(await runNow()).not.toBe(runId);
    },
  );

  it.each([
    { prompt: "Summarize the other feed." },
    { modelProvider: "example", modelId: "example-model" },
  ])("starts a new run after the routine changed: %o", async (data) => {
    const runId = await runNow();
    await system.routine.update({ where: { id: routineId }, data });
    const changed = await runNow();
    expect(changed).not.toBe(runId);
    expect(await runNow()).toBe(changed);
  });

  it.each([
    { modelProvider: "bot", modelId: "actual" },
    { thinkingLevel: "low" },
    { modelProvider: null, modelId: null, thinkingLevel: null },
  ])(
    "reuses a disconnected manual run until its requested model or effort changes: %o",
    async (edit) => {
      await system.routine.update({
        where: { id: routineId },
        data: { modelProvider: "example", modelId: "offline", thinkingLevel: "high" },
      });
      const runId = await runNow();
      // What startTurnModel records once the bot takes over.
      const actual = {
        modelProvider: "bot",
        modelId: "actual",
        modelPinned: false,
        thinkingLevel: null,
      };
      await system.run.update({ where: { id: runId }, data: { status: "running", ...actual } });
      expect(await runNow()).toBe(runId);
      expect(await runCount()).toBe(1);
      await system.routine.update({ where: { id: routineId }, data: { name: "Renamed" } });
      expect(await runNow()).toBe(runId);
      await system.routine.update({ where: { id: routineId }, data: edit });
      const changed = await runNow();
      expect(changed).not.toBe(runId);
      expect(await runNow()).toBe(changed);
      expect(await system.run.findUnique({ where: { id: runId } })).toMatchObject(actual);
    },
  );

  it.each([true, false])(
    "returns the working run after a backup took over (legacy task: %s)",
    async (legacy) => {
      const model = { modelProvider: "example", modelId: "example-model" };
      await system.routine.update({ where: { id: routineId }, data: model });
      const runId = await runNow();
      await system.run.update({
        where: { id: runId },
        data: {
          modelId: "example-backup",
          ...(legacy ? { task: { update: { routineModelSnapshot: null } } } : {}),
        },
      });
      expect(await runNow()).toBe(runId);
      await system.routine.update({ where: { id: routineId }, data: { modelId: "example-other" } });
      expect(await runNow()).not.toBe(runId);
    },
  );

  it("gives a request id its own run, even when repeated after that run finished", async () => {
    const working = await runNow();
    const own = await runNow(ada, "request-1");
    expect(own).not.toBe(working);
    await system.run.update({ where: { id: own }, data: { status: "completed" } });
    expect(await runNow(ada, "request-1")).toBe(own);
  });

  it("does not return a scheduled run or another member's", async () => {
    const work = { spaceId, botId, threadId, userId: ada, status: "running" };
    const task = await system.task.create({ data: { ...work, prompt: PROMPT } });
    const scheduled = await system.run.create({
      data: { ...work, taskId: task.id, trigger: "routine", routineId },
    });
    const bobs = await runNow(bob);
    const mine = await runNow();
    expect(new Set([scheduled.id, bobs, mine]).size).toBe(3);
  });
});
