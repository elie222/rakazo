import { randomUUID } from "node:crypto";
import type { BackgroundJob } from "@rakazo/adapter-kit";
import { ONCE_ROUTINE_CRON, stuckWorkStatusMessage } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  appendEvent,
  asSystem,
  createDb,
  createThreadMessage,
  provisionMessagingIdentity,
  runAsSystem,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createRunExecutor } from "../runs/executor/executor.js";
import { findPendingRoutineTick, routineTimerNonce } from "./routine-coalescing.js";
import { deleteSpentRoutine } from "./routine-end.js";

const url = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE === "1" && url ? describe : describe.skip;
describePostgres("routine timer coalescing (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let identity: { userId: string; spaceId: string; botId: string; threadId: string };
  const address = `routine-${randomUUID()}@rakazo.test`;
  beforeAll(async () => {
    db = createDb(url!);
    system = asSystem(db.prisma);
    const provisioned = await runAsSystem("routine coalescing fixture", () =>
      provisionMessagingIdentity(db.prisma, { provider: "email", address }),
    );
    const { userId, spaceId, botId, threadId } = provisioned;
    identity = { userId, spaceId, botId, threadId };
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
  async function fixture() {
    const routine = await system.routine.create({
      data: {
        ...identity,
        name: "timer fixture",
        prompt: "fixture",
        crons: ["* * * * *"],
        active: true,
      },
    });
    const config = { ...identity, routineId: routine.id, prompt: "fixture" };
    async function create(tx: Prisma.TransactionClient, clientNonce: string | null) {
      const task = await tx.task.create({
        data: { ...identity, prompt: "fixture", status: "queued" },
      });
      return tx.run.create({
        data: {
          ...identity,
          routineId: routine.id,
          taskId: task.id,
          trigger: "routine",
          status: "queued",
          clientNonce,
        },
      });
    }
    return { routine, config, create };
  }

  it("keeps a spent one-shot when an app subscription lands after cleanup reads it", async () => {
    const { routine, config } = await fixture();
    const where = { id: routine.id };
    await system.routine.update({
      where,
      data: { active: false, crons: [ONCE_ROUTINE_CRON], lastRunAt: new Date() },
    });
    const subscriptions = [
      { kind: "app", provider: "example", app: "calendar", event: "created", accountId: "test" },
    ];
    const cleanup = db.prisma.$extends({
      query: {
        routine: {
          async deleteMany({ args, query }) {
            await system.routine.update({ where, data: { subscriptions } });
            return query(args);
          },
        },
      },
    });
    const events = { notify: vi.fn(), publishSpaceChange: vi.fn() };
    expect(
      await deleteSpentRoutine({ prisma: asSystem(cleanup) as PrismaClient, events }, config),
    ).toBe(false);
    expect((await system.routine.findUniqueOrThrow({ where })).subscriptions).toEqual(
      subscriptions,
    );
    expect(events.publishSpaceChange).not.toHaveBeenCalled();

    await system.routine.update({ where, data: { subscriptions: [] } });
    expect(await deleteSpentRoutine({ prisma: system, events }, config)).toBe(true);
  });

  it("serializes concurrent ticks into one pending catch-up", async () => {
    const { routine, config, create } = await fixture();
    const tick = (index: number) =>
      system.$transaction(async (tx) => {
        await tx.routine.update({ where: { id: routine.id }, data: { lastRunAt: new Date() } });
        return (
          (await findPendingRoutineTick(tx, config)) ??
          create(tx, routineTimerNonce(routine.id, `tick-${index}`))
        );
      });
    const results = await Promise.all([tick(1), tick(2)]);
    expect(results[0]!.id).toBe(results[1]!.id);
    expect(await system.run.count({ where: { routineId: routine.id } })).toBe(1);
  });

  it("waits for a thread lock before locking the queued ticks it may cancel", async () => {
    const { routine, config, create } = await fixture();
    const queued = await system.$transaction(async (tx) => {
      await create(tx, routineTimerNonce(routine.id, "2026-01-01T00:00:00Z"));
      return create(tx, routineTimerNonce(routine.id, "2026-01-01T00:01:00Z"));
    });
    const locked = deferred();
    const coalesced = system.$transaction(
      async (tx) => {
        await locked.promise;
        await tx.routine.update({ where: { id: routine.id }, data: { lastRunAt: new Date() } });
        return findPendingRoutineTick(tx, config);
      },
      { timeout: 10_000 },
    );
    try {
      await system.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM threads WHERE id = ${identity.threadId} FOR NO KEY UPDATE`;
        const [holder] = await tx.$queryRaw<[{ pid: number }]>`SELECT pg_backend_pid() AS pid`;
        locked.resolve();
        await vi.waitFor(async () => {
          const [blocked] = await tx.$queryRaw<[{ waiting: boolean }]>`
            SELECT EXISTS (
              SELECT 1 FROM pg_stat_activity WHERE ${holder.pid} = ANY(pg_blocking_pids(pid))
            ) AS waiting`;
          expect(blocked.waiting).toBe(true);
        });
        // A claimant holding the thread must still be able to lock the candidate.
        await tx.$queryRaw`SELECT id FROM runs WHERE id = ${queued.id} FOR NO KEY UPDATE NOWAIT`;
      });
    } finally {
      locked.resolve();
      await coalesced;
    }
  });

  it("preserves ambiguous legacy runs even with scheduled firing events", async () => {
    const { config, create } = await fixture();
    const legacy = await system.$transaction((tx) => create(tx, null));
    await appendEvent(system, {
      spaceId: identity.spaceId,
      threadId: identity.threadId,
      botId: identity.botId,
      type: "routine.fired",
      runId: legacy.id,
      payload: { routineId: config.routineId, scheduledFor: "2026-01-01T00:00:00Z" },
    });
    expect(await system.$transaction((tx) => findPendingRoutineTick(tx, config))).toBeNull();
    expect(await system.run.findUnique({ where: { id: legacy.id } })).toMatchObject({
      status: "queued",
    });
  });
  it("preserves a queued one-shot when its routine is edited into a recurring timer", async () => {
    const { routine, create } = await fixture();
    const scheduledAt = new Date(Date.now() - 1_000);
    await system.routine.update({
      where: { id: routine.id },
      data: {
        crons: [ONCE_ROUTINE_CRON],
        nextRunAt: scheduledAt,
      },
    });
    const executor = createRunExecutor({
      prisma: system,
      jobs: {
        enqueue: async () => undefined,
        cancel: async () => undefined,
        close: async () => undefined,
      },
      events: {
        append: (input: Parameters<typeof appendEvent>[1]) => appendEvent(system, input),
        notify: async () => undefined,
      },
    } as unknown as Parameters<typeof createRunExecutor>[0]);
    await executor.wakeRoutine(routine.id, scheduledAt.toISOString());
    const oneShot = await system.run.findFirstOrThrow({ where: { routineId: routine.id } });
    expect(oneShot.clientNonce).toBe(`routine-once:${routine.id}:${scheduledAt.toISOString()}`);
    let duplicateId: string | null = null;
    for (let tick = 0; tick < 3; tick++) {
      const dueAt = new Date(scheduledAt.getTime() + tick);
      await system.routine.update({
        where: { id: routine.id },
        data: {
          crons: ["* * * * *"],
          active: true,
          nextRunAt: dueAt,
        },
      });
      await executor.wakeRoutine(routine.id, dueAt.toISOString());
      if (tick === 0) {
        const duplicate = await system.$transaction((tx) =>
          create(tx, routineTimerNonce(routine.id, "duplicate")),
        );
        duplicateId = duplicate.id;
      }
    }
    expect(await system.run.findUnique({ where: { id: oneShot.id } })).toMatchObject({
      status: "queued",
    });
    expect(await system.run.count({ where: { routineId: routine.id } })).toBe(3);
    expect(await system.run.findUnique({ where: { id: duplicateId! } })).toMatchObject({
      status: "cancelled",
    });
    expect(
      await system.run.count({
        where: {
          routineId: routine.id,
          status: "queued",
          clientNonce: { startsWith: `routine-timer:${routine.id}:` },
        },
      }),
    ).toBe(1);
    expect(await system.event.count({ where: { runId: oneShot.id, type: "run.cancelled" } })).toBe(
      0,
    );
  });
  it("keeps an existing busy-computer delay on a reused run", async () => {
    const { config, create, routine } = await fixture();
    const pending = await system.$transaction((tx) =>
      create(tx, routineTimerNonce(routine.id, "tick")),
    );
    const wakeAt = new Date(Date.now() + 60_000);
    const updated = await system.run.update({ where: { id: pending.id }, data: { wakeAt } });
    await system.$transaction((tx) => findPendingRoutineTick(tx, config));
    expect(await system.run.findUniqueOrThrow({ where: { id: pending.id } })).toMatchObject({
      wakeAt,
      updatedAt: updated.updatedAt,
    });
  });
  it("cancels redundant recurring ticks without touching an actual attempt", async () => {
    const { config, create, routine } = await fixture();
    const older = await system.$transaction((tx) =>
      create(tx, routineTimerNonce(routine.id, "older")),
    );
    const duplicate = await system.$transaction((tx) =>
      create(tx, routineTimerNonce(routine.id, "duplicate")),
    );
    const attempted = await system.$transaction((tx) =>
      create(tx, routineTimerNonce(routine.id, "attempted")),
    );
    await system.attempt.create({ data: { runId: attempted.id, fence: 1, status: "running" } });
    const reused = await system.$transaction((tx) => findPendingRoutineTick(tx, config));
    expect(reused?.id).toBe(older.id);
    expect(reused?.cancelledEvents).toHaveLength(1);
    expect(await system.run.findUnique({ where: { id: duplicate.id } })).toMatchObject({
      status: "cancelled",
    });
    expect(await system.task.findUnique({ where: { id: duplicate.taskId } })).toMatchObject({
      status: "cancelled",
    });
    expect(
      await system.event.count({ where: { runId: duplicate.id, type: "run.cancelled" } }),
    ).toBe(1);
    expect(await system.run.findUnique({ where: { id: attempted.id } })).toMatchObject({
      status: "queued",
    });
  });
  it("coalesces a full batch of matches across pages within the default transaction deadline", async () => {
    const { routine, config } = await fixture();
    const rows = Array.from({ length: 102 }, () => ({ id: randomUUID(), taskId: randomUUID() }));
    await system.task.createMany({
      data: rows.map(({ taskId }, index) => ({
        ...identity,
        id: taskId,
        status: "queued",
        prompt: index === 1 ? "previous" : "fixture",
      })),
    });
    await system.run.createMany({
      data: rows.map(({ id, taskId }, index) => ({
        ...identity,
        id,
        taskId,
        routineId: routine.id,
        trigger: "routine",
        status: "queued",
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
        clientNonce: routineTimerNonce(routine.id, `tick-${index}`),
      })),
    });
    const reused = await system.$transaction((tx) => findPendingRoutineTick(tx, config));
    expect(reused?.cancelledEvents).toHaveLength(99);
    const pending = await system.run.findMany({
      where: { routineId: routine.id, status: "queued" },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });
    expect(pending.map(({ id }) => id)).toEqual([rows[0]!.id, rows[1]!.id, rows[101]!.id]);
  });
  it("finds pending recurring work behind over a page of ambiguous legacy rows", async () => {
    const { routine, config, create } = await fixture();
    const rows = Array.from({ length: 120 }, () => ({ id: randomUUID(), taskId: randomUUID() }));
    await system.task.createMany({
      data: rows.map(({ taskId }) => ({
        ...identity,
        id: taskId,
        status: "queued",
        prompt: "fixture",
      })),
    });
    await system.run.createMany({
      data: rows.map(({ id, taskId }) => ({
        ...identity,
        id,
        taskId,
        routineId: routine.id,
        trigger: "routine",
        status: "queued",
        createdAt: new Date("2026-01-01T00:00:00Z"),
      })),
    });
    const pending = await system.$transaction((tx) =>
      create(tx, routineTimerNonce(routine.id, "tick")),
    );
    for (let tick = 0; tick < 3; tick++) {
      expect(await system.$transaction((tx) => findPendingRoutineTick(tx, config))).toMatchObject({
        id: pending.id,
      });
    }
    expect(await system.run.count({ where: { routineId: routine.id, status: "queued" } })).toBe(
      121,
    );
    expect(await system.run.count({ where: { routineId: routine.id, status: "cancelled" } })).toBe(
      0,
    );
  });
  it.each(["leased", "completed"])(
    "preserves an already %s run when its publication rejects",
    async (status) => {
      const { routine } = await fixture();
      const dueAt = new Date(Date.now() - 1_000);
      await system.routine.update({ where: { id: routine.id }, data: { nextRunAt: dueAt } });
      const published: string[] = [];
      const executor = createRunExecutor({
        prisma: system,
        jobs: {
          enqueue: async (job: BackgroundJob) => {
            published.push(job.name);
            if (job.name !== "run.continue") return;
            // Emulate the independent dispatcher winning before notification fails.
            const dispatched = await system.run.update({
              where: { id: job.payload.runId },
              data: {
                status,
                leaseFence: 1,
                ...(status === "leased"
                  ? { leaseOwner: "fixture-worker" }
                  : { completedAt: new Date() }),
              },
            });
            if (status === "completed") {
              await system.task.update({
                where: { id: dispatched.taskId },
                data: { status: "completed" },
              });
            }
            throw new Error("notification failed after dispatch");
          },
          cancel: async () => undefined,
          close: async () => undefined,
        },
        events: {
          append: (input: Parameters<typeof appendEvent>[1]) => appendEvent(system, input),
          notify: async () => undefined,
        },
      } as unknown as Parameters<typeof createRunExecutor>[0]);
      await executor.wakeRoutine(routine.id, dueAt.toISOString());
      const surviving = await system.run.findFirstOrThrow({ where: { routineId: routine.id } });
      expect(surviving.status).toBe(status);
      expect(await system.task.findUnique({ where: { id: surviving.taskId } })).toMatchObject({
        status: status === "completed" ? "completed" : "queued",
      });
      expect(
        (
          await system.routine.findUniqueOrThrow({ where: { id: routine.id } })
        ).nextRunAt!.getTime(),
      ).toBeGreaterThan(dueAt.getTime());
      expect(published).toEqual(["run.continue", "routine.wakeup"]);
      // Retrying the original occurrence is now a safe no-op, not a nonce conflict.
      await executor.wakeRoutine(routine.id, dueAt.toISOString());
      expect(await system.run.count({ where: { routineId: routine.id } })).toBe(1);
    },
  );
  it("preserves work reused by a later tick before the original publication rejects", async () => {
    const { routine } = await fixture();
    const dueAt = new Date(Date.now() - 1_000);
    await system.routine.update({ where: { id: routine.id }, data: { nextRunAt: dueAt } });
    const clock = vi.spyOn(Date, "now");
    let laterTickFired = false;
    let advancedSchedule: Date | null = null;
    let reusedId: string | null = null;
    let executor: ReturnType<typeof createRunExecutor>;
    executor = createRunExecutor({
      prisma: system,
      jobs: {
        enqueue: async (job: BackgroundJob) => {
          if (job.name !== "run.continue" || laterTickFired) return;
          reusedId = job.payload.runId;
          laterTickFired = true;
          const afterFirstTick = await system.routine.findUniqueOrThrow({
            where: { id: routine.id },
          });
          // The first publication stalls until the next natural occurrence is due.
          clock.mockReturnValue(afterFirstTick.nextRunAt!.getTime() + 1_000);
          await executor.wakeRoutine(routine.id, afterFirstTick.nextRunAt!.toISOString());
          advancedSchedule = (await system.routine.findUniqueOrThrow({ where: { id: routine.id } }))
            .nextRunAt;
          throw new Error("first publication failed after catch-up reuse");
        },
        cancel: async () => undefined,
        close: async () => undefined,
      },
      events: {
        append: (input: Parameters<typeof appendEvent>[1]) => appendEvent(system, input),
        notify: async () => undefined,
      },
    } as unknown as Parameters<typeof createRunExecutor>[0]);
    try {
      await executor.wakeRoutine(routine.id, dueAt.toISOString());
      expect(laterTickFired).toBe(true);
      const surviving = await system.run.findUniqueOrThrow({ where: { id: reusedId! } });
      expect(surviving).toMatchObject({ status: "queued", leaseFence: 0 });
      expect(await system.task.findUnique({ where: { id: surviving.taskId } })).toMatchObject({
        status: "queued",
      });
      expect(
        (await system.routine.findUniqueOrThrow({ where: { id: routine.id } })).nextRunAt,
      ).toEqual(advancedSchedule);
      expect(await system.run.count({ where: { routineId: routine.id } })).toBe(1);
    } finally {
      clock.mockRestore();
    }
  });
  it.each([false, true])(
    "replaces an unanswered question only when no other tick is running (sibling: %s)",
    async (sibling) => {
      const { routine, create } = await fixture();
      const dueAt = new Date(Date.now() - 1_000);
      const waiting = await system.$transaction((tx) =>
        create(tx, routineTimerNonce(routine.id, "earlier")),
      );
      await system.run.update({
        where: { id: waiting.id },
        data: { status: "waiting_input", updatedAt: new Date(dueAt.getTime() - 60_000) },
      });
      if (sibling) {
        const other = await system.$transaction((tx) =>
          create(tx, routineTimerNonce(routine.id, "other")),
        );
        await system.run.update({ where: { id: other.id }, data: { status: "running" } });
      }
      await system.routine.update({ where: { id: routine.id }, data: { nextRunAt: dueAt } });
      let wake = "";
      await createThreadMessage(system, {
        threadId: identity.threadId,
        role: "user",
        authorUserId: identity.userId,
        blocks: [{ kind: "text", text: "Hello" }],
        clientNonce: `stuck-expired:${waiting.id}`,
      });
      const enqueue = async (job: BackgroundJob) => {
        if (job.name === "routine.wakeup") wake = job.payload.scheduledFor;
      };
      const executor = createRunExecutor({
        prisma: system,
        jobs: {
          enqueue,
          enqueueIn: async (_tx: unknown, job: BackgroundJob) => enqueue(job),
          cancel: async () => undefined,
        },
        events: {
          append: (input: Parameters<typeof appendEvent>[1]) => appendEvent(system, input),
          notify: async () => {
            expect(wake).toBeTruthy();
            // A schedule edit replaces the queued wake after the transaction commits.
            await system.routine.update({
              where: { id: routine.id },
              data: { nextRunAt: new Date(dueAt.getTime() + 86400001) },
            });
            wake = "edited";
          },
        },
      } as unknown as Parameters<typeof createRunExecutor>[0]);

      // A page action can hold a foreign-key reference while it waits for the routine.
      await system.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM threads WHERE id = ${identity.threadId} FOR KEY SHARE`;
        await executor.wakeRoutine(routine.id, dueAt.toISOString());
      });

      if (sibling) {
        expect(await system.run.count({ where: { routineId: routine.id } })).toBe(2);
        expect(await system.run.findUnique({ where: { id: waiting.id } })).toMatchObject({
          status: "waiting_input",
        });
        return;
      }
      expect(wake).toBe("edited");
      expect(await system.run.findUnique({ where: { id: waiting.id } })).toMatchObject({
        status: "cancelled",
        error: stuckWorkStatusMessage("waiting_input"),
      });
      expect(
        await system.run.findUnique({
          where: {
            spaceId_clientNonce: {
              spaceId: identity.spaceId,
              clientNonce: routineTimerNonce(routine.id, dueAt.toISOString()),
            },
          },
        }),
      ).toMatchObject({ status: "queued" });
    },
  );
});
