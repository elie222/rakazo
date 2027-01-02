import { randomBytes } from "node:crypto";
import { createRouterClient } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, clearThread, createDb, createThreadEvents, runAsTenant } from "@rakazo/db";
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

  const routinesFor = (userId: string) =>
    createRouterClient(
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
    ).routines;
  const runNow = async (userId = ada, clientNonce?: string) =>
    (await routinesFor(userId).testRun({ routineId, clientNonce })).runId;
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
    const scheduled = await system.run.create({
      data: { ...work, prompt: PROMPT, trigger: "routine", routineId },
    });
    const bobs = await runNow(bob);
    const mine = await runNow();
    expect(new Set([scheduled.id, bobs, mine]).size).toBe(3);
  });

  it("shows only the owner the script of the latest finished tick until the chat is cleared", async () => {
    let day = 0;
    const tick = (code: string | null, data = {}, writtenBy?: string) => {
      const createdAt = new Date(Date.UTC(2026, 0, ++day));
      return system.run.create({
        data: {
          spaceId,
          botId,
          threadId,
          userId: ada,
          prompt: PROMPT,
          status: "completed",
          trigger: "routine",
          routineId,
          clientNonce: `routine-timer:${routineId}:${createdAt.toISOString()}`,
          routineScript: code && JSON.stringify({ key: "key", code, writtenBy }),
          createdAt,
          ...data,
        },
      });
    };
    const script = async (userId = ada, page = {}) =>
      (await routinesFor(userId).history({ routineId, ...page })).script;

    expect(await script()).toBeUndefined();
    const { id, createdAt } = await tick("return 1");
    await tick(null, { status: "running" });
    await tick(null, { clientNonce: null });
    expect(await script()).toEqual({ code: "return 1" });
    expect(await script(bob)).toBeUndefined();
    const before = { id, createdAt: createdAt.toISOString() };
    expect(await script(ada, { before })).toBeUndefined();
    await system.routine.update({ where: { id: routineId }, data: { userId: bob } });
    expect(await script()).toBeUndefined();
    expect(await script(bob)).toBeUndefined();
    await system.routine.update({ where: { id: routineId }, data: { userId: ada } });

    await tick(`return "ghp_${"a1B2".repeat(9)}"`);
    expect(await script()).toEqual({ code: null });
    await tick(null, { status: "failed" });
    expect(await script()).toBeUndefined();
    const group = await system.chatGroup.create({ data: { spaceId, userId: ada, name: "Group" } });
    const groupThread = await system.thread.create({
      data: { spaceId, userId: ada, groupId: group.id },
    });
    await tick("return 2", { threadId: groupThread.id });
    expect(await script()).toBeUndefined();

    await system.run.updateMany({
      where: { routineId, status: "running" },
      data: { status: "failed" },
    });
    await tick("return 3");
    expect(await script()).toEqual({ code: "return 3" });

    const usage = (runId: string, totalTokens: number | null, data = {}) => ({
      spaceId,
      userId: ada,
      runId,
      provider: "p",
      model: "m",
      totalTokens,
      ...data,
    });
    const use = (...data: ReturnType<typeof usage>[]) => system.usageRecord.createMany({ data });
    const writer = await tick("return 4", { id: "writer" }, "writer");
    await use(usage("writer", 2_200), usage("writer", 50, { fundingSource: "operator" }));
    expect(await script()).toEqual({ code: "return 4" });
    const first = await tick("return 4", {}, writer.id);
    await use(
      usage(first.id, 350),
      usage("helper", 100, { parentRunId: first.id }),
      usage(first.id, null, { operationKind: "image" }),
    );
    const tokens = { writing: 2_200, replaying: 450 };
    expect(await script()).toEqual({
      code: "return 4",
      replayedAt: first.createdAt.toISOString(),
      tokens,
    });
    // While the bot was private the routine ran in another chat, without this script.
    const elsewhere = await tick(null, { threadId: groupThread.id });
    await use(usage(elsewhere.id, 5_000));
    const unknown = await tick("return 4", {}, writer.id);
    await use(usage(unknown.id, 900), usage(unknown.id, null));
    const manual = await tick(null, { clientNonce: null });
    await use(usage(manual.id, 5_000));
    expect(await script()).toMatchObject({ tokens });
    // A quiet replay calls no model.
    await tick("return 4", {}, writer.id);
    expect(await script()).toMatchObject({ tokens: { writing: 2_200, replaying: 225 } });

    await runAsTenant({ spaceId, userId: ada }, () =>
      clearThread(app.prisma, { spaceId, threadId, botId }),
    );
    expect(await script()).toBeUndefined();
  });
});
