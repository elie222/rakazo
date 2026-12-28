import { randomBytes } from "node:crypto";
import { createRouterClient } from "@orpc/server";
import { createRunExecutor } from "@rakazo/adapters";
import type { Actor, MessageBlock } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, createDb, createThreadEvents, finalizeRun, runAsSystem } from "@rakazo/db";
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

  const api = (userId = ada) => {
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
    return routines;
  };
  const runNow = async (userId = ada, clientNonce?: string) => {
    return (await api(userId).testRun({ routineId, clientNonce })).runId;
  };
  const runCount = () => system.run.count({ where: { routineId } });

  beforeAll(async () => {
    owner = createDb(migrationUrl!, { encryptContent: true });
    app = createDb(runtimeUrl!, { poolMax: 4, encryptContent: true });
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

  async function group(name: string) {
    const other = await system.bot.create({ data: { spaceId, userId: ada, name, color: "#000" } });
    return system.chatGroup.create({
      data: {
        name,
        spaceId,
        userId: ada,
        members: { create: [{ botId }, { botId: other.id }] },
        thread: { create: { spaceId, userId: ada } },
      },
      include: { thread: true },
    });
  }

  async function complete(runId: string, blocks: MessageBlock[], explicitSilence = false) {
    const lease = { leaseOwner: "worker", leaseFence: 1 };
    const run = await system.run.update({
      where: { id: runId },
      data: { ...lease, status: "running" },
    });
    const attempt = await system.attempt.create({ data: { runId, fence: 1, status: "running" } });
    const finish = () =>
      runAsSystem("routine result test", () =>
        finalizeRun(app.prisma, {
          ...lease,
          spaceId,
          botId,
          threadId: run.threadId,
          runId,
          taskId: run.taskId,
          attemptId: attempt.id,
          outcome: "completed",
          blocks,
          explicitSilence,
        }),
      );
    const attempts = await Promise.all([finish(), finish()]);
    expect(attempts.filter(Boolean)).toHaveLength(1);
    return run;
  }

  it("sends one final text to each selected group without a source reply, file, transcript or wake", async () => {
    const a = await group("Research");
    const b = await group("Management");
    const choices = await api().deliveryGroups({ botId });
    expect(choices.map((group) => group.id).sort()).toEqual([a.id, b.id].sort());
    const resultDelivery = { originalChat: false, groupIds: [a.id, b.id] };
    const saved = await api().create({
      botId,
      name: "Digest",
      prompt: PROMPT,
      crons: ["0 9 * * 1"],
      resultDelivery,
    });
    routineId = saved.id;
    expect(saved.resultDelivery).toEqual(resultDelivery);
    expect((await api().update({ routineId, name: "Report" })).resultDelivery).toEqual(
      resultDelivery,
    );
    await expect(runNow(bob)).rejects.toThrow();
    const runId = await runNow();
    const final = { kind: "text", text: "@Research All clear" } as const;
    const run = await complete(runId, [
      { kind: "text", text: "Working" },
      { kind: "steps", steps: [{ label: "Tool", count: 1, note: "Private" }] },
      final,
      { kind: "file", artifactId: "private", name: "private.txt", mimeType: "text/plain", size: 1 },
    ]);
    expect(run.threadId).toBe(threadId);
    expect(await system.message.count({ where: { runId } })).toBe(0);
    for (const target of [a, b]) {
      const where = { threadId: target.thread!.id };
      const messages = await system.message.findMany({ where });
      expect(messages).toMatchObject([{ role: "bot", botId, runId: null, blocks: [final] }]);
      const stored = await owner.pool.query(
        'SELECT m.blocks, e.payload FROM messages m JOIN events e ON e."threadId" = m."threadId" WHERE m.id = $1',
        [messages[0]!.id],
      );
      expect(stored.rows).toHaveLength(1);
      expect(JSON.stringify(stored.rows)).not.toContain(final.text);
      expect(await system.run.count({ where })).toBe(0);
      expect(
        await system.event.count({ where: { ...where, type: "thread.message.created" } }),
      ).toBe(1);
    }
    expect((await api().history({ routineId })).runs[0]).toMatchObject({
      groupsPosted: 2,
      deliveryFailed: false,
    });
  });

  it("uses the same group origin for a scheduled tick, deduplicates it and skips a removed membership", async () => {
    const origin = await group("Origin");
    const gone = await group("Gone");
    const active = await group("Active");
    const due = new Date(Date.now() - 60000);
    await system.routine.update({
      where: { id: routineId },
      data: {
        threadId: origin.thread!.id,
        active: true,
        nextRunAt: due,
      },
    });
    const saved = await api().update({
      routineId,
      resultDelivery: { originalChat: true, groupIds: [origin.id, gone.id, active.id] },
    });
    expect(saved.resultDelivery?.groupIds).toEqual([gone.id, active.id]);
    const executor = createRunExecutor({
      prisma: app.prisma,
      events: createThreadEvents(app.prisma),
      jobs: { enqueue: vi.fn(), cancel: vi.fn() },
    } as unknown as Parameters<typeof createRunExecutor>[0]);
    await runAsSystem("scheduled delivery", () =>
      executor.wakeRoutine(routineId, due.toISOString()),
    );
    const queued = await system.run.findFirstOrThrow({ where: { routineId } });
    expect(queued.threadId).toBe(origin.thread!.id);
    await system.chatGroupMember.deleteMany({ where: { groupId: gone.id, botId } });
    await complete(queued.id, [{ kind: "text", text: "Done" }]);
    expect(await runCount()).toBe(1);
    for (const target of [origin, active, gone]) {
      expect(
        await system.message.count({ where: { threadId: target.thread!.id, role: "bot" } }),
      ).toBe(target === gone ? 0 : 1);
    }
    expect((await api().history({ routineId })).runs[0]).toMatchObject({
      groupsPosted: 1,
      deliveryFailed: true,
    });
    expect((await api(bob).history({ routineId })).runs[0]?.deliveryFailed).toBeUndefined();
  });

  it("keeps private execution scoped to its owner and rechecks posting rights", async () => {
    const target = await group("Shared");
    const where = { id: botId };
    await system.bot.update({ where, data: { conversationMode: "private" } });
    try {
      const resultDelivery = { originalChat: false, groupIds: [target.id] };
      const saved = await api().create({
        botId,
        name: "Private digest",
        prompt: PROMPT,
        crons: ["0 9 * * 1"],
        resultDelivery,
      });
      routineId = saved.id;
      await expect(runNow(bob)).rejects.toThrow();
      const blocks = [{ kind: "text", text: "Shareable digest" }] as const;
      const run = await complete(await runNow(), [...blocks]);
      expect(await system.thread.findUnique({ where: { id: run.threadId } })).toMatchObject({
        memberUserId: ada,
        memberBotId: botId,
      });
      const second = await runNow();
      await system.bot.update({ where, data: { disabledBuiltinTools: ["message_group"] } });
      expect(await api().deliveryGroups({ botId })).toEqual([]);
      await complete(second, [...blocks]);
      expect(await system.message.count({ where: { threadId: target.thread!.id } })).toBe(1);
      expect((await api().history({ routineId })).runs[0]?.deliveryFailed).toBe(true);
    } finally {
      await system.bot.update({
        where,
        data: { conversationMode: "shared", disabledBuiltinTools: [] },
      });
    }
  });

  it("refuses a group from a different Space on create and edit", async () => {
    const foreign = await system.space.create({
      data: { id: `${spaceId}-foreign`, organizationId, name: "Other" },
    });
    try {
      const group = await system.chatGroup.create({
        data: { spaceId: foreign.id, userId: ada, name: "Other" },
      });
      const resultDelivery = { originalChat: false, groupIds: [group.id] };
      await expect(
        api().create({
          botId,
          name: "Digest",
          prompt: PROMPT,
          crons: ["0 9 * * 1"],
          resultDelivery,
        }),
      ).rejects.toThrow(/unavailable/);
      await expect(api().update({ routineId, resultDelivery })).rejects.toThrow(/unavailable/);
    } finally {
      await system.space.delete({ where: { id: foreign.id } });
    }
  });

  it("rejects unavailable groups and stale edits, and never redirects an in-flight result", async () => {
    const a = await group("Team");
    const b = await group("Team");
    const delivery = { originalChat: false, groupIds: [a.id] };
    await expect(api(bob).update({ routineId, resultDelivery: delivery })).rejects.toThrow();
    await expect(
      api().update({ routineId, resultDelivery: { ...delivery, groupIds: ["unknown"] } }),
    ).rejects.toThrow();
    await api().update({ routineId, resultDelivery: delivery });
    const runId = await runNow();
    await api().update({ routineId, resultDelivery: { ...delivery, groupIds: [b.id] } });
    await expect(
      api().update({ routineId, expectedResultDelivery: delivery, prompt: "Other context" }),
    ).rejects.toThrow(/destinations changed/);
    await expect(
      api().update({ routineId, expectedResultDelivery: delivery, resultDelivery: delivery }),
    ).rejects.toThrow();
    await complete(runId, [{ kind: "text", text: "Earlier result" }]);
    const silent = await runNow();
    await complete(silent, [{ kind: "text", text: "NO_RESPONSE" }], true);
    const archived = await runNow();
    await system.chatGroup.update({ where: { id: b.id }, data: { archivedAt: new Date() } });
    await complete(archived, [{ kind: "text", text: "Newer result" }]);
    expect(
      await system.message.count({ where: { threadId: { in: [a.thread!.id, b.thread!.id] } } }),
    ).toBe(0);
    expect(
      await system.message.count({ where: { runId: { in: [runId, silent, archived] } } }),
    ).toBe(0);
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
});
