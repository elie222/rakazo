import type { BackgroundJob, JobPublisher } from "@rakazo/adapter-kit";
import { Prisma } from "@rakazo/db";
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

function signIn(connectorId: string, organizationId: string | null = null) {
  const id = `${connectorId}-gmail${organizationId ? `-${organizationId}` : ""}`;
  const row = { id, connectorId, provider: "gmail", displayName: "Gmail", providerRef: id };
  return { ...row, organizationId, status: "connected" };
}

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
      count: vi.fn(async () => 0),
      findUnique: vi.fn(async () => ({
        prompt: "check current work",
        modelProvider: null,
        modelId: null,
        thinkingLevel: null,
      })),
    },
    run: {
      findFirst: vi.fn(async (): Promise<{ id: string } | null> => null),
      findMany: vi.fn(async () => (reuse ? [pending] : [])),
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
    connection: { findMany: vi.fn(async () => [signIn("fake")]) },
    space: { findFirst: vi.fn(async () => null), findUnique: vi.fn(async () => null) },
    spacePolicy: { findUnique: vi.fn(async () => null) },
    agentSkill: { findMany: vi.fn(async () => []) },
    $transaction: vi.fn(async (callback: (client: unknown) => Promise<unknown>) => callback(tx)),
  };
  const enqueue = vi.fn(async (_job: BackgroundJob) => undefined);
  const append = vi.fn();
  const provider = (id: string) => ({
    describe: () => ({ id }),
    catalog: vi.fn(async () => [
      { connectorId: id, slug: "gmail", name: "Gmail", logo: null, connected: true },
    ]),
    needsReconnect: vi.fn(async () => true),
    listConnectedRefs: vi.fn(async (): Promise<string[]> => []),
  });
  const app = provider("fake");
  const providers = [app];
  const executor = createRunExecutor({
    prisma,
    connectors: { managed: () => app, managedProviders: () => providers },
    jobs: { enqueue, cancel: vi.fn(), close: vi.fn() },
    events: { append, publishSpaceChange: vi.fn(async () => undefined) },
  } as unknown as Parameters<typeof createRunExecutor>[0]);
  return { executor, prisma, routine, tx, enqueue, append, scheduledAt, app, providers, provider };
}

describe("recurring routine catch-up", () => {
  it("skips a scheduled tick while an earlier run from the same timer is active", async () => {
    const { executor, tx, enqueue, append, scheduledAt } = pendingTimerFixture(false);
    tx.run.findFirst.mockResolvedValueOnce({ id: "active-1" });

    await executor.wakeRoutine("routine-1", scheduledAt.toISOString());

    expect(tx.run.findFirst).toHaveBeenCalledWith({
      where: {
        routineId: "routine-1",
        userId: "user-1",
        threadId: "thread-1",
        trigger: "routine",
        status: { in: ["queued", "leased", "running", "waiting_input", "waiting_takeover"] },
        clientNonce: { startsWith: "routine-timer:routine-1:" },
      },
      select: { id: true },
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

  it.each(["timed", "watching"])(
    "ends a held %s routine when its next occurrence falls after its end",
    async (kind) => {
      const endsAt = new Date(Date.now() + 5 * 60_000);
      // The next timed match is ten minutes out, so it falls after the end above.
      const later = new Date(Date.now() + 10 * 60_000);
      const timing =
        kind === "timed"
          ? { crons: [`${later.getUTCMinutes()} ${later.getUTCHours()} * * *`], timezone: "UTC" }
          : { watch: { kind: "tool", tool: "brain_changed", everyMinutes: 30 } };
      const { executor, prisma, tx, enqueue, scheduledAt } = pendingTimerFixture(false, {
        ...timing,
        endsAt,
        reconnectApp: { connectorId: "fake", provider: "gmail", since: "2027-01-06T10:00:00.000Z" },
      });
      prisma.routine.deleteMany.mockResolvedValueOnce({ count: 0 });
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
      expect(prisma.routine.updateMany).toHaveBeenCalledWith({
        where: { id: "routine-1", userId: "user-1", active: true, nextRunAt: scheduledAt, endsAt },
        data: { nextRunAt: null },
      });
      expect(tx.run.create).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    },
  );
});

describe("a routine on hold for an app sign-in", () => {
  const reconnectApp = {
    connectorId: "fake",
    provider: "gmail",
    since: "2027-01-06T10:00:00.000Z",
  };
  const cleared = {
    where: { id: "routine-1", reconnectApp: { equals: reconnectApp } },
    data: { reconnectApp: Prisma.DbNull },
  };

  it("skips its occurrence while the app still needs a sign-in", async () => {
    const { executor, prisma, tx, enqueue, append, scheduledAt } = pendingTimerFixture(false, {
      reconnectApp,
    });
    await executor.wakeRoutine("routine-1", scheduledAt.toISOString());
    expect(prisma.routine.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: "routine-1", active: true, nextRunAt: scheduledAt },
      data: { nextRunAt: expect.any(Date) },
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(tx.run.create).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: "routine.wakeup" }),
    );
  });

  it("skips a held watch without checking, keeping its interval", async () => {
    const watch = { kind: "tool", tool: "brain_changed", everyMinutes: 30 };
    const { executor, prisma, tx, scheduledAt } = pendingTimerFixture(false, {
      reconnectApp,
      watch,
    });
    await executor.wakeRoutine("routine-1", scheduledAt.toISOString());
    const [{ data }] = prisma.routine.updateMany.mock.calls[0] as unknown as [
      { data: { nextRunAt: Date } },
    ];
    expect(data.nextRunAt.getTime() - Date.now()).toBeGreaterThan(29 * 60_000);
    expect(data.nextRunAt.getTime() - Date.now()).toBeLessThanOrEqual(30 * 60_000);
    expect(prisma.bot.findUnique).not.toHaveBeenCalled();
    expect(tx.run.create).not.toHaveBeenCalled();
  });

  it("keeps holding when the app cannot be checked", async () => {
    const { executor, prisma, tx, app, scheduledAt } = pendingTimerFixture(false, {
      reconnectApp,
    });
    app.needsReconnect.mockRejectedValueOnce(new Error("provider down"));
    await executor.wakeRoutine("routine-1", scheduledAt.toISOString());
    expect(prisma.routine.updateMany).not.toHaveBeenCalledWith(cleared);
    expect(tx.run.create).not.toHaveBeenCalled();
  });

  it("clears the hold and runs once the app works again", async () => {
    const { executor, prisma, tx, app, scheduledAt } = pendingTimerFixture(false, {
      reconnectApp,
    });
    app.needsReconnect.mockResolvedValueOnce(false);
    await executor.wakeRoutine("routine-1", scheduledAt.toISOString());
    expect(prisma.routine.updateMany).toHaveBeenCalledWith(cleared);
    expect(tx.run.create).toHaveBeenCalledOnce();
  });

  it("keeps holding without a sign-in in this Space, even when the app works", async () => {
    const { executor, prisma, tx, app, scheduledAt } = pendingTimerFixture(false, {
      reconnectApp,
    });
    prisma.connection.findMany.mockResolvedValueOnce([]);
    app.needsReconnect.mockResolvedValue(false);
    await executor.wakeRoutine("routine-1", scheduledAt.toISOString());
    expect(prisma.routine.updateMany).not.toHaveBeenCalledWith(cleared);
    expect(tx.run.create).not.toHaveBeenCalled();
  });

  it("clears the hold when another provider's sign-in works", async () => {
    const f = pendingTimerFixture(false, { reconnectApp });
    const other = f.provider("other");
    other.needsReconnect.mockResolvedValue(false);
    f.providers.push(other);
    f.prisma.connection.findMany.mockResolvedValueOnce([signIn("fake"), signIn("other")]);
    await f.executor.wakeRoutine("routine-1", f.scheduledAt.toISOString());
    expect(f.prisma.routine.updateMany).toHaveBeenCalledWith(cleared);
    expect(f.tx.run.create).toHaveBeenCalledOnce();
  });

  it("keeps holding when the organization's sign-in cannot be checked", async () => {
    const { executor, prisma, tx, app, scheduledAt } = pendingTimerFixture(false, {
      reconnectApp,
    });
    prisma.connection.findMany.mockResolvedValueOnce([signIn("fake", "org-1")]);
    app.listConnectedRefs.mockRejectedValue(new Error("provider down"));
    await executor.wakeRoutine("routine-1", scheduledAt.toISOString());
    expect(prisma.routine.updateMany).not.toHaveBeenCalledWith(cleared);
    expect(tx.run.create).not.toHaveBeenCalled();
  });

  it("clears the hold when a second provider confirms while the first never answers", async () => {
    const f = pendingTimerFixture(false, { reconnectApp });
    f.app.catalog.mockReturnValue(new Promise(() => undefined));
    const other = f.provider("other");
    other.needsReconnect.mockResolvedValue(false);
    f.providers.push(other);
    f.prisma.connection.findMany.mockResolvedValueOnce([signIn("fake"), signIn("other")]);
    await f.executor.wakeRoutine("routine-1", f.scheduledAt.toISOString());
    expect(f.prisma.routine.updateMany).toHaveBeenCalledWith(cleared);
    expect(f.tx.run.create).toHaveBeenCalledOnce();
  });

  it("clears the hold when the organization's account works beside a stale personal row", async () => {
    const f = pendingTimerFixture(false, { reconnectApp });
    const shared = signIn("fake", "org-1");
    f.app.listConnectedRefs.mockResolvedValue([shared.providerRef]);
    // The personal listing never answers; the shared one is read in the organization's own scope.
    f.app.catalog.mockImplementation((async (context: { organizationId?: string }) =>
      context.organizationId === "org-1"
        ? [{ connectorId: "fake", slug: "gmail", name: "Gmail", logo: null, connected: true }]
        : new Promise(() => undefined)) as never);
    f.prisma.connection.findMany.mockResolvedValueOnce([signIn("fake"), shared]);
    await f.executor.wakeRoutine("routine-1", f.scheduledAt.toISOString());
    expect(f.prisma.routine.updateMany).toHaveBeenCalledWith(cleared);
    expect(f.tx.run.create).toHaveBeenCalledOnce();
  });

  it("skips without a run when the hold starts between its check and its claim", async () => {
    const { executor, prisma, tx, enqueue, scheduledAt } = pendingTimerFixture(false);
    tx.routine.updateMany.mockImplementationOnce((async ({ where }: { where: object }) => ({
      count: "reconnectApp" in where ? 0 : 1,
    })) as never);
    tx.routine.count.mockResolvedValueOnce(1);
    await executor.wakeRoutine("routine-1", scheduledAt.toISOString());
    expect(tx.run.create).not.toHaveBeenCalled();
    expect(prisma.routine.updateMany).toHaveBeenCalledWith({
      where: { id: "routine-1", active: true, nextRunAt: scheduledAt },
      data: { nextRunAt: expect.any(Date) },
    });
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: "routine.wakeup" }),
    );
  });
});
