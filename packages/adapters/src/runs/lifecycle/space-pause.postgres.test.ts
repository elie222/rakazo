import { randomUUID } from "node:crypto";
import type { BackgroundJob } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import {
  appendEvent,
  asSystem,
  createDb,
  provisionMessagingIdentity,
  runAsSystem,
  setSpacePaused,
} from "@rakazo/db";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createRunExecutor } from "../executor/executor.js";
import { createJobReconciler } from "../wakeups/job-reconciler.js";

const url = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE === "1" && url ? describe : describe.skip;

describePostgres("work in a paused Space (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let identity: { userId: string; spaceId: string; botId: string; threadId: string };
  const address = `space-pause-${randomUUID()}@rakazo.test`;
  const enqueued: BackgroundJob[] = [];
  const jobs = {
    enqueue: async (job: BackgroundJob) => {
      enqueued.push(job);
    },
    enqueueIn: async (_tx: unknown, job: BackgroundJob) => {
      enqueued.push(job);
    },
    enqueueManyIn: async () => undefined,
    cancelIn: async () => undefined,
    cancel: async () => undefined,
    close: async () => undefined,
  };
  let executor: ReturnType<typeof createRunExecutor>;

  beforeAll(async () => {
    db = createDb(url!);
    system = asSystem(db.prisma);
    const provisioned = await runAsSystem("space pause fixture", () =>
      provisionMessagingIdentity(db.prisma, { provider: "email", address }),
    );
    const { userId, spaceId, botId, threadId } = provisioned;
    identity = { userId, spaceId, botId, threadId };
    executor = createRunExecutor({
      prisma: system,
      jobs,
      events: {
        append: (input: Parameters<typeof appendEvent>[1]) => appendEvent(system, input),
        notify: async () => undefined,
      },
    } as unknown as Parameters<typeof createRunExecutor>[0]);
  });
  afterEach(async () => {
    enqueued.length = 0;
    await setSpacePaused(system, identity.spaceId, false);
  });
  afterAll(async () => {
    if (identity) {
      await system.messagingIdentity.deleteMany({ where: { address } });
      await system.organization.deleteMany({ where: { id: identity.spaceId } });
      await system.user.deleteMany({ where: { id: identity.userId } });
    }
    if (db) {
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  });

  it("fires no routine and leaves its schedule as it was", async () => {
    const dueAt = new Date(Date.now() - 60_000);
    const routine = await system.routine.create({
      data: {
        ...identity,
        name: "digest",
        prompt: "Summarize the inbox",
        crons: ["* * * * *"],
        active: true,
        nextRunAt: dueAt,
      },
    });
    await setSpacePaused(system, identity.spaceId, true);

    await executor.wakeRoutine(routine.id, dueAt.toISOString());

    expect(await system.run.count({ where: { routineId: routine.id } })).toBe(0);
    expect(await system.routine.findUniqueOrThrow({ where: { id: routine.id } })).toMatchObject({
      active: true,
      nextRunAt: dueAt,
      lastRunAt: null,
    });
  });

  it("keeps a paused Space's due routines off the queue until it resumes", async () => {
    const dueAt = new Date(Date.now() - 60_000);
    const routine = await system.routine.create({
      data: {
        ...identity,
        name: "standup",
        prompt: "Post the standup",
        crons: ["* * * * *"],
        active: true,
        nextRunAt: dueAt,
      },
    });
    const reconcile = () =>
      createJobReconciler({ prisma: system, jobs }, { maxPagesPerPass: 1000 }).reconcileOnce();
    const wakes = () =>
      enqueued.filter(
        (job) =>
          job.name === "routine.wakeup" &&
          (job.payload as { routineId: string }).routineId === routine.id,
      );
    await setSpacePaused(system, identity.spaceId, true);

    await reconcile();
    expect(wakes()).toHaveLength(0);

    await setSpacePaused(system, identity.spaceId, false);
    await reconcile();
    expect(wakes()).toHaveLength(1);
  });

  it("stops a run that was queued as the Space paused instead of starting it", async () => {
    const task = await system.task.create({
      data: { ...identity, prompt: "Draft the reply", status: "queued" },
    });
    const run = await system.run.create({
      data: { ...identity, taskId: task.id, trigger: "chat", status: "queued" },
    });
    await setSpacePaused(system, identity.spaceId, true);

    await executor.continueRun(run.id, "worker-1");

    expect(await system.run.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
      status: "cancelled",
      leaseOwner: null,
    });
    expect(
      await system.event.findFirst({ where: { runId: run.id, type: "run.cancelled" } }),
    ).toMatchObject({ payload: { reason: "space_paused" } });
  });
});
