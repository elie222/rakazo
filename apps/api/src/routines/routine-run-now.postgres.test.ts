import { randomBytes } from "node:crypto";
import { createRouterClient } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, createDb, createThreadEvents } from "@rakazo/db";
import { MarkdownMemoryStore } from "@rakazo/memory";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { listRoutineRuns } from "./routine-runs.js";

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

  it("shows the current chat's latest tick to the routine's owner only and compares customer usage across the window", async () => {
    vi.stubEnv("CODE_MODE_DENO", process.execPath);
    vi.stubEnv("CODE_MODE_BOT_IDS", "");
    const mode = (conversationMode: string) =>
      system.bot.update({ where: { id: botId }, data: { conversationMode } });
    const history = async (userId = ada, space = spaceId) =>
      (
        await listRoutineRuns(
          system,
          { load: vi.fn() },
          { userId, spaceId: space, email: `${userId}@rakazo.test`, isDeploymentOwner: false },
          routineId,
        )
      ).script;
    const privateChat = await system.thread.create({
      data: { spaceId, memberBotId: botId, userId: ada, memberUserId: ada },
    });
    let tick = 0;
    const save = async (chat: string, writer?: string, userId = ada) => {
      const createdAt = new Date(Date.UTC(2025, 0, ++tick));
      const id = `${routineId}-${tick}`;
      const common = { threadId: chat, spaceId, botId, userId, status: "completed", createdAt };
      const task = await system.task.create({
        data: {
          ...common,
          prompt: PROMPT,
          routineScript: JSON.stringify({ code: "return 1", key: "key" }),
          routineScriptInfo: {
            generation: 0,
            writtenBy: writer ?? id,
            replay: Boolean(writer),
            quiet: false,
          },
        },
      });
      return system.run.create({
        data: {
          ...common,
          id,
          taskId: task.id,
          routineId,
          trigger: "routine",
          clientNonce: `routine-timer:${routineId}:${createdAt.toISOString()}`,
        },
      });
    };
    try {
      await mode("private");
      const writer = await save(privateChat.id);
      expect(await history()).toEqual({ code: "return 1" });
      await expect(history(bob)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(history(ada, "other-space")).rejects.toMatchObject({ code: "NOT_FOUND" });
      for (let i = 0; i < 20; i++) await save(privateChat.id, writer.id);
      const replay = await save(privateChat.id, writer.id);
      const usage = (runId: string, totalTokens: number | null, fundingSource = "customer") => ({
        spaceId,
        userId: ada,
        provider: "test",
        model: "test",
        runId,
        totalTokens,
        fundingSource,
      });
      await system.usageRecord.createMany({
        data: [
          usage(writer.id, 100),
          usage(writer.id, 50, "operator"),
          usage(replay.id, null, "operator"),
          { ...usage("helper", 100), parentRunId: replay.id },
          usage(`${routineId}-20`, null),
          usage(`${routineId}-20`, 600),
        ],
      });
      expect(await history()).toMatchObject({
        tokens: { writing: 100, replaying: 100 },
        replay: { replied: false },
      });
      await system.routine.update({ where: { id: routineId }, data: { prompt: "Changed" } });
      expect(await history()).toBeUndefined();
      await system.routine.update({ where: { id: routineId }, data: { prompt: PROMPT } });
      await mode("shared");
      expect(await history()).toBeUndefined();
      const shared = await save(threadId);
      await save(threadId, shared.id);
      await system.usageRecord.createMany({
        data: [usage(shared.id, 200), usage(`${routineId}-${tick}`, 50)],
      });
      expect(await history()).toMatchObject({
        code: "return 1",
        tokens: { writing: 200, replaying: 50 },
      });
      expect(await history(bob)).toBeUndefined();
      await mode("private");
      expect(await history()).toBeUndefined();
      const group = await system.chatGroup.create({
        data: { spaceId, userId: ada, name: "Group" },
      });
      const groupChat = await system.thread.create({
        data: { spaceId, userId: ada, groupId: group.id },
      });
      await save(groupChat.id);
      expect(await history()).toBeUndefined();
      await system.routine.update({ where: { id: routineId }, data: { userId: bob } });
      const other = await system.thread.create({
        data: { spaceId, userId: bob, memberBotId: botId, memberUserId: bob },
      });
      await save(other.id, undefined, bob);
      expect((await history(bob))?.code).toBe("return 1");
      await expect(history(ada)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await mode("shared");
      expect(await history(ada)).toBeUndefined();
      // A member's own routine on a bot someone else created.
      await save(threadId, undefined, bob);
      expect((await history(bob))?.code).toBe("return 1");
      expect(await history(ada)).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
      await mode("shared");
      await system.usageRecord.deleteMany({ where: { spaceId } });
    }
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

  it("returns the working run after a backup model took over", async () => {
    const model = { modelProvider: "example", modelId: "example-model" };
    await system.routine.update({ where: { id: routineId }, data: model });
    const runId = await runNow();
    await system.run.update({ where: { id: runId }, data: { modelId: "example-backup" } });
    expect(await runNow()).toBe(runId);
    await system.routine.update({ where: { id: routineId }, data: { modelId: "example-other" } });
    expect(await runNow()).not.toBe(runId);
  });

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
