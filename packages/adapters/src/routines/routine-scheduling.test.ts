import type { BackgroundJob, JobPublisher } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { deferFutureRoutine } from "../runs/assembly/run-routines.js";
import { createRunExecutor } from "../runs/executor/executor.js";

describe("routine scheduling", () => {
  it("never fires a future occurrence early", async () => {
    const scheduledAt = new Date(Date.now() + 60_000);
    const enqueue = vi.fn(async (_job: BackgroundJob) => undefined);
    const jobs: JobPublisher = {
      enqueue,
      enqueueIn: async () => undefined,
      enqueueManyIn: async () => undefined,
      cancelIn: async () => undefined,
      cancel: async () => undefined,
      close: async () => undefined,
    };

    expect(await deferFutureRoutine(jobs, "routine-1", scheduledAt)).toBe(true);

    expect(enqueue).toHaveBeenCalledWith({
      name: "routine.wakeup",
      payload: { routineId: "routine-1", scheduledFor: scheduledAt.toISOString() },
      availableAt: scheduledAt,
      replaceKey: "routine:routine-1",
    });
  });
});

function pendingTimerFixture(reuse = true, patch: Record<string, unknown> = {}) {
  const scheduledAt = new Date(Date.now() - 1_000);
  const routine = {
    id: "routine-1",
    spaceId: "space-1",
    botId: "bot-1",
    userId: "user-1",
    prompt: "check current work",
    crons: ["* * * * *"],
    timezone: "UTC",
    active: true,
    nextRunAt: scheduledAt as Date | null,
    watch: null,
    ...patch,
  };
  const pending = {
    id: "pending-1",
    taskId: "task-1",
    leaseFence: 0,
    updatedAt: scheduledAt,
    task: { prompt: "check current work" },
  };
  const tx = {
    $queryRaw: vi.fn(async () => []),
    space: { findUnique: vi.fn(async () => null), findFirst: vi.fn(async () => null) },
    computerExecutionLease: { findMany: vi.fn(async () => []) },
    computer: { findMany: vi.fn(async () => []) },
    routine: {
      updateMany: vi.fn(async () => ({ count: 1 })),
      findUnique: vi.fn(async () => ({
        prompt: "check current work",
        modelProvider: null,
        modelId: null,
        thinkingLevel: null,
      })),
    },
    run: {
      findMany: vi.fn(async (): Promise<Array<{ id: string }>> => (reuse ? [pending] : [])),
      updateMany: vi.fn(async () => ({ count: 1 })),
      findUnique: vi.fn(async (): Promise<{ id: string } | null> => null),
      create: vi.fn(async () => ({ id: "new-1", taskId: "task-1" })),
      deleteMany: vi.fn(async () => ({ count: 1 })),
    },
    task: {
      create: vi.fn(async () => ({ id: "task-1" })),
      deleteMany: vi.fn(async () => ({ count: 1 })),
    },
    thread: { findUnique: vi.fn(async () => null) },
  };
  const prisma = {
    user: { findUnique: vi.fn(async () => null) },
    routine: {
      findUnique: vi.fn(async () => routine),
      updateMany: vi.fn(async () => ({ count: 1 })),
      deleteMany: vi.fn(async () => ({ count: 1 })),
    },
    bot: { findUnique: vi.fn(async () => ({ id: "bot-1", thread: { id: "thread-1" } })) },
    space: { findFirst: vi.fn(async () => null) },
    agentSkill: { findMany: vi.fn(async () => []) },
    $transaction: vi.fn(async (callback: (client: unknown) => Promise<unknown>) => callback(tx)),
  };
  const enqueue = vi.fn(async (_job: BackgroundJob) => undefined);
  const append = vi.fn();
  const executor = createRunExecutor({
    prisma,
    jobs: { enqueue, cancel: vi.fn(), close: vi.fn() },
    events: { append, publishSpaceChange: vi.fn(async () => undefined) },
  } as unknown as Parameters<typeof createRunExecutor>[0]);
  return { executor, prisma, routine, tx, enqueue, append, scheduledAt };
}

describe("recurring routine catch-up", () => {
  it("skips a scheduled tick while an earlier run from the same timer is active", async () => {
    const { executor, tx, enqueue, append, scheduledAt } = pendingTimerFixture(false);
    tx.run.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: "active-1" }]);

    await executor.wakeRoutine("routine-1", scheduledAt.toISOString());

    expect(tx.run.findMany).toHaveBeenCalledWith({
      take: 2,
      where: {
        routineId: "routine-1",
        userId: "user-1",
        threadId: "thread-1",
        trigger: "routine",
        status: { in: ["queued", "leased", "running", "waiting_input", "waiting_takeover"] },
        clientNonce: { startsWith: "routine-timer:routine-1:" },
      },
      select: { id: true, status: true, updatedAt: true },
    });
    expect(tx.run.create).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: "routine.wakeup" }),
    );
  });
  it("keeps one pending run and advances the next tick without a duplicate firing event", async () => {
    const { executor, tx, enqueue, append, scheduledAt } = pendingTimerFixture();
    await executor.wakeRoutine("routine-1", scheduledAt.toISOString());
    expect(tx.run.create).not.toHaveBeenCalled();
    expect(tx.task.create).not.toHaveBeenCalled();
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "run.continue",
        payload: { runId: "pending-1" },
        keepExisting: true,
      }),
    );
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ name: "routine.wakeup" }));
    expect(append).not.toHaveBeenCalled();
  });
  it("keeps the advanced schedule when publishing a reused run's wakeup fails", async () => {
    const { executor, tx, enqueue, scheduledAt } = pendingTimerFixture();
    enqueue.mockRejectedValueOnce(new Error("publisher unavailable"));
    await executor.wakeRoutine("routine-1", scheduledAt.toISOString());
    expect(tx.run.deleteMany).not.toHaveBeenCalled();
    expect(tx.task.deleteMany).not.toHaveBeenCalled();
    expect(tx.routine.updateMany).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenLastCalledWith(expect.objectContaining({ name: "routine.wakeup" }));
  });
  it("preserves unclaimed durable work and advances scheduling when publication fails", async () => {
    const { executor, tx, enqueue, append, scheduledAt } = pendingTimerFixture(false);
    enqueue.mockRejectedValueOnce(new Error("publisher unavailable"));
    await executor.wakeRoutine("routine-1", scheduledAt.toISOString());
    expect(tx.run.deleteMany).not.toHaveBeenCalled();
    expect(tx.task.deleteMany).not.toHaveBeenCalled();
    expect(tx.routine.updateMany).toHaveBeenCalledTimes(1);
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({ type: "routine.fired", runId: "new-1" }),
    );
    expect(enqueue).toHaveBeenLastCalledWith(expect.objectContaining({ name: "routine.wakeup" }));
  });
  it("advances past an occurrence that already fired instead of firing it again", async () => {
    const { executor, tx, enqueue, append, scheduledAt } = pendingTimerFixture(false);
    tx.run.findUnique.mockResolvedValueOnce({ id: "fired-1" });
    await executor.wakeRoutine("routine-1", scheduledAt.toISOString());
    expect(tx.routine.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.run.create).not.toHaveBeenCalled();
    expect(tx.task.create).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
    expect(enqueue).toHaveBeenCalledOnce();
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ name: "routine.wakeup" }));
  });
});

describe("a routine with an end", () => {
  it("stays on with no later run on its last run before the end", async () => {
    const endsAt = new Date();
    const { executor, tx, enqueue, scheduledAt } = pendingTimerFixture(false, { endsAt });
    await executor.wakeRoutine("routine-1", scheduledAt.toISOString());
    expect(tx.routine.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ endsAt }),
      data: expect.objectContaining({ nextRunAt: null }),
    });
    expect(tx.routine.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ active: false }) }),
    );
    expect(tx.run.create).toHaveBeenCalledOnce();
    expect(enqueue).not.toHaveBeenCalledWith(expect.objectContaining({ name: "routine.wakeup" }));
  });

  it("ends without running when woken past its end", async () => {
    const endsAt = new Date(Date.now() - 60_000);
    const { executor, prisma, scheduledAt } = pendingTimerFixture(false, { endsAt });
    await executor.wakeRoutine("routine-1", scheduledAt.toISOString());
    expect(prisma.routine.deleteMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: "routine-1",
        userId: "user-1",
        active: true,
        nextRunAt: scheduledAt,
        endsAt,
      }),
    });
    expect(prisma.routine.updateMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe("routine device availability", () => {
  it.each([
    ["no paired computer", []],
    ["only an offline computer", [{ deviceId: "mac-1", name: "Mac", connected: false }]],
  ])("pauses and explains when a Mac routine wakes with %s", async (_case, devices) => {
    const { prisma, tx, scheduledAt } = pendingTimerFixture(false, {
      name: "Daily Mac backup",
      computerPromptHash: "hash-1",
    });
    const messageCreate = vi.fn(async () => ({ id: "msg-1", seq: 1 }));
    Object.assign(tx, {
      $executeRaw: vi.fn(async () => 0),
      message: { create: messageCreate },
      thread: {
        findUnique: vi.fn(async () => null),
        update: vi.fn(async () => ({ nextMessageSeq: 2, spaceId: "space-1" })),
      },
    });
    const cancel = vi.fn(async () => undefined);
    const executor = createRunExecutor({
      prisma: prisma as never,
      userDevices: { list: vi.fn(async () => devices) } as never,
      events: { notify: vi.fn(async () => undefined) } as never,
      jobs: {
        enqueue: vi.fn(async () => undefined),
        enqueueIn: async () => undefined,
        enqueueManyIn: async () => undefined,
        cancelIn: async () => undefined,
        cancel,
        close: async () => undefined,
      },
      eventBus: { append: vi.fn(async () => undefined) } as never,
      publishSpaceChange: vi.fn(async () => undefined),
      connectors: { list: async () => [], execute: async () => ({}) } as never,
      modelCatalog: { resolve: async () => ({}) } as never,
    } as never);

    await executor.wakeRoutine("routine-1", scheduledAt.toISOString());

    expect(prisma.routine.updateMany).toHaveBeenCalledWith({
      where: { id: "routine-1", userId: "user-1", active: true, nextRunAt: scheduledAt },
      data: { active: false, nextRunAt: null, failurePaused: true },
    });
    expect(cancel).toHaveBeenCalledWith("routine:routine-1");
    expect(messageCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          blocks: [
            {
              kind: "text",
              text: expect.stringContaining('Paused "Daily Mac backup" because your Mac'),
            },
          ],
        }),
      }),
    );
    expect(tx.run.create).not.toHaveBeenCalled();
  });

  it("pauses and explains when a phone usage routine wakes with no granted phone", async () => {
    const { prisma, tx, scheduledAt } = pendingTimerFixture(false, {
      name: "Evening screen time",
      watch: { kind: "tool", tool: "phone_app_usage", everyMinutes: 60 },
    });
    const messageCreate = vi.fn(async () => ({ id: "msg-2", seq: 1 }));
    Object.assign(prisma, {
      userDevice: { findMany: vi.fn(async () => []) },
    });
    Object.assign(tx, {
      $executeRaw: vi.fn(async () => 0),
      message: { create: messageCreate },
      thread: {
        findUnique: vi.fn(async () => null),
        update: vi.fn(async () => ({ nextMessageSeq: 2, spaceId: "space-1" })),
      },
    });
    const executor = createRunExecutor({
      prisma: prisma as never,
      events: { notify: vi.fn(async () => undefined) } as never,
      jobs: {
        enqueue: vi.fn(async () => undefined),
        enqueueIn: async () => undefined,
        enqueueManyIn: async () => undefined,
        cancelIn: async () => undefined,
        cancel: vi.fn(async () => undefined),
        close: async () => undefined,
      },
      eventBus: { append: vi.fn(async () => undefined) } as never,
      publishSpaceChange: vi.fn(async () => undefined),
      connectors: { list: async () => [], execute: async () => ({}) } as never,
      modelCatalog: { resolve: async () => ({}) } as never,
    } as never);

    await executor.wakeRoutine("routine-1", scheduledAt.toISOString());

    expect(prisma.routine.updateMany).toHaveBeenCalledWith({
      where: { id: "routine-1", userId: "user-1", active: true, nextRunAt: scheduledAt },
      data: { active: false, nextRunAt: null, failurePaused: true },
    });
    expect(messageCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          blocks: [
            {
              kind: "text",
              text: expect.stringContaining('Paused "Evening screen time" because no phone'),
            },
          ],
        }),
      }),
    );
    expect(tx.run.create).not.toHaveBeenCalled();
  });
});
