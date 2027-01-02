import type { AgentHomeStore, JobPublisher, SandboxProvider } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sleepComputerIfIdle } from "../computers/computer-idle.js";
import { EXECUTION_LEASE_MS } from "../computers/computer-lifecycle.js";
import type { RoutineWatchTickDeps } from "./routine-watch.js";
import { checkRoutineWatch, RoutineWatchError, tickRoutineWatch } from "./routine-watch.js";

type LeaseRow = {
  computerId: string;
  botId: string;
  runId: string;
  fence: number;
  expiresAt: Date;
};

describe("computer watches hold an execution lease", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(
    (["team", "dedicated", "member"] as const).flatMap((scope) => [
      { scope, watch: { kind: "command", command: "sleep 15; printf 'ok\\n'" } },
      { scope, watch: { kind: "files", paths: ["inbox"] } },
    ]),
  )(
    "does not stop a $scope computer or pause the routine when idle sleep overlaps a $watch.kind watch",
    async ({ scope, watch }) => {
      const harness = watchLeaseHarness(watch, { scope });
      const tick = tickRoutineWatch(
        harness.deps,
        harness.routine,
        harness.target,
        harness.scheduledAt,
      );
      await harness.watchStarted;
      await sleepComputerIfIdle(harness.sleepDeps, harness.computer.id);
      expect(harness.sandbox.stop).not.toHaveBeenCalled();
      expect(harness.computer.state).toBe("running");
      harness.finishWatch();
      expect(await tick).toEqual({ run: false });
      expect(paused(harness)).toBe(false);
      expect(harness.routineActive()).toBe(true);
    },
  );

  it.each(
    (["team", "dedicated", "member"] as const).flatMap((scope) => [
      { scope, watch: { kind: "command", command: "printf 'ok\\n'" } },
      { scope, watch: { kind: "files", paths: ["inbox"] } },
    ]),
  )(
    "releases the $scope $watch.kind watch lease so a later idle sleep can suspend",
    async ({ scope, watch }) => {
      const harness = watchLeaseHarness(watch, { scope });
      const reading = checkRoutineWatch(harness.deps, harness.routine);
      await harness.watchStarted;
      expect(liveLeases(harness)).not.toEqual([]);
      harness.finishWatch();
      await reading;
      expect(liveLeases(harness)).toEqual([]);
      await sleepComputerIfIdle(harness.sleepDeps, harness.computer.id);
      expect(harness.sandbox.stop).toHaveBeenCalledOnce();
      expect(harness.computer.state).toBe("suspended");
    },
  );

  it.each([{ exit: { code: 1, stderr: "boom" } }, { exit: { throwTimeout: true } }])(
    "releases the lease after a watch $exit",
    async ({ exit }) => {
      const harness = watchLeaseHarness({ kind: "command", command: "false" }, { exit });
      const reading = checkRoutineWatch(harness.deps, harness.routine);
      await harness.watchStarted;
      expect(liveLeases(harness)).not.toEqual([]);
      harness.finishWatch();
      await expect(reading).rejects.toBeInstanceOf(RoutineWatchError);
      expect(liveLeases(harness)).toEqual([]);
      await sleepComputerIfIdle(harness.sleepDeps, harness.computer.id);
      expect(harness.sandbox.stop).toHaveBeenCalledOnce();
      expect(harness.computer.state).toBe("suspended");
    },
  );

  it.each(["team", "dedicated", "member"] as const)(
    "retries without pausing or releasing another holder's lease when a %s computer is busy",
    async (scope) => {
      const harness = watchLeaseHarness(
        { kind: "command", command: "printf 'ok\\n'" },
        { holdWatch: false, scope },
      );
      harness.leases.push({
        computerId: harness.computer.id,
        botId: "bot-1",
        runId: "run-live",
        fence: 1,
        expiresAt: new Date(Date.now() + 60_000),
      });
      expect(
        await tickRoutineWatch(harness.deps, harness.routine, harness.target, harness.scheduledAt),
      ).toEqual({ run: false });
      expect(paused(harness)).toBe(false);
      expect(harness.routineActive()).toBe(true);
      expect(harness.execute).not.toHaveBeenCalled();
      expect(harness.sandbox.isRunning).not.toHaveBeenCalled();
      expect(harness.leases).toEqual([
        expect.objectContaining({ runId: "run-live", botId: "bot-1", fence: 1 }),
      ]);
      expect(harness.jobs.enqueue).toHaveBeenCalled();
    },
  );

  it.each([{ renew: "lost" }, { renew: "throw" }] as const)(
    "retries without pausing when lease renew $renew mid-watch",
    async ({ renew }) => {
      vi.useFakeTimers();
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);
      try {
        const harness = watchLeaseHarness(
          { kind: "command", command: "printf 'ok\\n'" },
          { holdProvision: true, holdWatch: false },
        );
        if (renew === "throw") {
          const updateMany = harness.prisma.computerExecutionLease.updateMany;
          harness.prisma.computerExecutionLease.updateMany = vi.fn(async (args) => {
            if (
              args.where.expiresAt &&
              typeof args.where.expiresAt === "object" &&
              "gt" in args.where.expiresAt
            )
              throw new Error("renew failed");
            return updateMany(args);
          });
        }
        const tick = tickRoutineWatch(
          harness.deps,
          harness.routine,
          harness.target,
          harness.scheduledAt,
        );
        await harness.watchStarted;
        expect(liveLeases(harness)).not.toEqual([]);
        if (renew === "lost") {
          const held = harness.leases[0];
          if (!held) throw new Error("expected a live watch lease");
          held.expiresAt = new Date(0);
        }
        await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_MS / 5);
        expect(await tick).toEqual({ run: false });
        expect(paused(harness)).toBe(false);
        expect(harness.routineActive()).toBe(true);
        expect(harness.execute).not.toHaveBeenCalled();
        expect(liveLeases(harness)).toEqual([]);
        expect(harness.jobs.enqueue).toHaveBeenCalled();
        await Promise.resolve();
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    },
    4_000,
  );

  it("retries without pausing when lease renew fails during sandbox.execute", async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const harness = watchLeaseHarness({ kind: "command", command: "printf 'ok\\n'" });
      const tick = tickRoutineWatch(
        harness.deps,
        harness.routine,
        harness.target,
        harness.scheduledAt,
      );
      await harness.watchStarted;
      expect(harness.execute).toHaveBeenCalled();
      expect(liveLeases(harness)).not.toEqual([]);
      const held = harness.leases[0];
      if (!held) throw new Error("expected a live watch lease");
      held.expiresAt = new Date(0);
      await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_MS / 5);
      expect(await tick).toEqual({ run: false });
      expect(paused(harness)).toBe(false);
      expect(harness.routineActive()).toBe(true);
      expect(liveLeases(harness)).toEqual([]);
      expect(harness.jobs.enqueue).toHaveBeenCalled();
      await Promise.resolve();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  }, 4_000);

  it("retries without pausing when lease renew never resolves", async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const harness = watchLeaseHarness(
        { kind: "command", command: "printf 'ok\\n'" },
        { holdProvision: true, holdWatch: false },
      );
      const updateMany = harness.prisma.computerExecutionLease.updateMany;
      harness.prisma.computerExecutionLease.updateMany = vi.fn(async (args) => {
        if (
          args.where.expiresAt &&
          typeof args.where.expiresAt === "object" &&
          "gt" in args.where.expiresAt
        )
          return new Promise(() => undefined);
        return updateMany(args);
      });
      const tick = tickRoutineWatch(
        harness.deps,
        harness.routine,
        harness.target,
        harness.scheduledAt,
      );
      await harness.watchStarted;
      expect(liveLeases(harness)).not.toEqual([]);
      await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_MS / 5 + EXECUTION_LEASE_MS / 4);
      expect(await tick).toEqual({ run: false });
      expect(paused(harness)).toBe(false);
      expect(harness.routineActive()).toBe(true);
      expect(harness.execute).not.toHaveBeenCalled();
      expect(liveLeases(harness)).toEqual([]);
      expect(harness.jobs.enqueue).toHaveBeenCalled();
      await Promise.resolve();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  }, 4_000);
});

function paused(harness: ReturnType<typeof watchLeaseHarness>) {
  return harness.updateMany.mock.calls.some(
    ([args]) => (args as { data?: { active?: boolean } }).data?.active === false,
  );
}

function liveLeases(harness: ReturnType<typeof watchLeaseHarness>) {
  const now = Date.now();
  return harness.leases.filter((lease) => lease.expiresAt.getTime() > now);
}

function watchLeaseHarness(
  watch: Record<string, unknown>,
  options: {
    holdWatch?: boolean;
    holdProvision?: boolean;
    scope?: "team" | "dedicated" | "member";
    exit?: { code?: number; stderr?: string; throwTimeout?: boolean };
  } = {},
) {
  const holdWatch = options.holdWatch ?? true;
  const holdProvision = options.holdProvision ?? false;
  const watchGate = deferred();
  const watchStarted = deferred();
  const finishWatch = () => {
    watchGate.resolve();
  };
  const markStarted = () => {
    watchStarted.resolve();
  };
  let stopped = false;
  const computer = {
    id: "computer-1",
    homeKey: "team-workspace",
    homeRevision: "rev-before",
    providerRef: "guest",
    kind: "docker",
    scope: options.scope ?? "team",
    state: "running",
    spaceId: "space-1",
    userId: "user-1",
    size: "standard",
    bots: [],
    space: {
      computerSize: "standard",
      computerBrowser: null,
      organization: null,
    },
    memberBotId: null,
    ownConnection: false,
    maintenanceId: null,
    controlHolder: "none",
    controlLeaseId: null,
    controlUserId: null,
    controlLeaseExpiresAt: null,
    controlBotId: null,
    runningSince: null,
    awakeUntil: null,
    lastForegroundAt: null,
    homeRevisionAt: null,
    homeBackupPendingAt: null,
    homeSaveLimit: null,
    homeStorageRevision: null,
    homeDiskId: null,
    restorePending: false,
    screenGeneration: 0,
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  };
  const leases: LeaseRow[] = [];
  const scheduledAt = new Date(Date.now() - 1_000);
  let active = true;
  const updateMany = vi.fn(
    async ({ data }: { data: { active?: boolean; nextRunAt?: Date | null } }) => {
      if (data.active === false) active = false;
      return { count: 1 };
    },
  );
  const execute = vi.fn(async function* (
    _computer: unknown,
    request: { argv: string[] },
    ctx?: { signal?: AbortSignal },
  ): AsyncGenerator<{ type: string; data?: string; code?: number }> {
    if (request.argv[0] === "mkdir") {
      yield { type: "exit", code: 0 };
      return;
    }
    if (request.argv[3] === "rakazo-background-probe") {
      yield { type: "stdout", data: "rakazo-background-idle\n" };
      yield { type: "exit", code: 1 };
      return;
    }
    if (request.argv[0] === "df") {
      yield {
        type: "stdout",
        data: "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 100 91 9 91% /home\n",
      };
      yield { type: "exit", code: 0 };
      return;
    }
    if (request.argv[3] === "rakazo-coding-agent-probe") {
      yield { type: "exit", code: 1 };
      return;
    }
    markStarted();
    if (holdWatch) {
      if (ctx?.signal) await waitForGateOrAbort(watchGate.promise, ctx.signal);
      else await watchGate.promise;
    }
    if (options.exit?.throwTimeout) throw new DOMException("timed out", "TimeoutError");
    if (stopped) {
      yield { type: "exit", code: 143 };
      return;
    }
    if (watch.kind === "files") yield { type: "stdout", data: "./inbox/note.txt\t3\t1.25\n" };
    else yield { type: "stdout", data: "ok\n" };
    if (options.exit?.stderr) yield { type: "stderr", data: options.exit.stderr };
    yield { type: "exit", code: options.exit?.code ?? 0 };
  });
  const sandbox = {
    execute,
    isRunning: vi.fn(async (_ref: unknown, ctx?: { signal?: AbortSignal }) => {
      if (holdProvision) {
        markStarted();
        if (ctx?.signal) await waitForGateOrAbort(watchGate.promise, ctx.signal);
        else await watchGate.promise;
      }
      return true;
    }),
    prepare: vi.fn(async () => undefined),
    stop: vi.fn(async () => {
      stopped = true;
    }),
    describe: () => ({ capabilities: { graphical: false, persistentHome: false } }),
    keepAlive: vi.fn(async () => undefined),
    exportWorkspace: vi.fn(async function* () {
      yield { path: "notes/result.txt", content: new TextEncoder().encode("durable") };
    }),
  };
  const jobs = {
    enqueue: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
    cancelIn: vi.fn(async () => undefined),
  };
  const leaseTable = {
    updateManyAndReturn: vi.fn(
      async ({
        where,
        data,
      }: {
        where: {
          computerId: string;
          botId: string;
          OR: Array<{ expiresAt?: { lt: Date }; runId?: string }>;
        };
        data: { runId: string; expiresAt: Date; fence: { increment: number } };
      }) => {
        const row = leases.find(
          (lease) => lease.computerId === where.computerId && lease.botId === where.botId,
        );
        if (!row) return [];
        const reclaim = where.OR.some((clause) => {
          if (clause.expiresAt?.lt) return row.expiresAt < clause.expiresAt.lt;
          if (clause.runId) return row.runId === clause.runId;
          return false;
        });
        if (!reclaim) return [];
        row.runId = data.runId;
        row.expiresAt = data.expiresAt;
        row.fence += data.fence.increment;
        return [{ fence: row.fence }];
      },
    ),
    createManyAndReturn: vi.fn(
      async ({
        data,
        skipDuplicates,
      }: {
        data: Array<{
          computerId: string;
          botId: string;
          runId: string;
          fence: number;
          expiresAt: Date;
        }>;
        skipDuplicates?: boolean;
      }) => {
        const inserted: Array<{ fence: number }> = [];
        for (const entry of data) {
          if (
            leases.some(
              (lease) => lease.computerId === entry.computerId && lease.botId === entry.botId,
            )
          ) {
            if (skipDuplicates) continue;
            throw Object.assign(new Error("unique"), { code: "P2002" });
          }
          leases.push({ ...entry });
          inserted.push({ fence: entry.fence });
        }
        return inserted;
      },
    ),
    updateMany: vi.fn(
      async ({
        where,
        data,
      }: {
        where: {
          computerId?: string;
          botId?: string;
          runId?: string;
          fence?: number;
          expiresAt?: { gt?: Date } | Date;
        };
        data: { expiresAt: Date };
      }) => {
        let count = 0;
        for (const lease of leases) {
          if (where.computerId && lease.computerId !== where.computerId) continue;
          if (where.botId && lease.botId !== where.botId) continue;
          if (where.runId && lease.runId !== where.runId) continue;
          if (where.fence !== undefined && lease.fence !== where.fence) continue;
          if (where.expiresAt instanceof Date) {
            if (lease.expiresAt.getTime() !== where.expiresAt.getTime()) continue;
          } else if (where.expiresAt?.gt && !(lease.expiresAt > where.expiresAt.gt)) continue;
          lease.expiresAt = data.expiresAt;
          count += 1;
        }
        return { count };
      },
    ),
    findMany: vi.fn(async ({ where }: { where: { computerId: string; expiresAt: { gt: Date } } }) =>
      leases
        .filter(
          (lease) => lease.computerId === where.computerId && lease.expiresAt > where.expiresAt.gt,
        )
        .map((lease) => ({ runId: lease.runId, fence: lease.fence })),
    ),
    findUnique: vi.fn(
      async ({ where }: { where: { computerId_botId: { computerId: string; botId: string } } }) =>
        leases.find(
          (lease) =>
            lease.computerId === where.computerId_botId.computerId &&
            lease.botId === where.computerId_botId.botId,
        ) ?? null,
    ),
  };
  const prisma = {
    $transaction: async <T>(work: (tx: unknown) => Promise<T>): Promise<T> => work(prisma),
    $queryRaw: vi.fn(async () => []),
    $executeRaw: vi.fn(async () => 1),
    bot: {
      findUnique: vi.fn(async () => ({
        id: "bot-1",
        computer: { id: computer.id, scope: computer.scope, kind: computer.kind },
      })),
      findMany: vi.fn(async () => [{ id: "bot-1", thread: { id: "thread-1" } }]),
    },
    routine: {
      findUnique: vi.fn(async () => ({ id: "routine-1" })),
      updateMany,
    },
    computer: {
      findUnique: vi.fn(async () => ({ ...computer })),
      findUniqueOrThrow: vi.fn(async () => ({ ...computer })),
      findFirst: vi.fn(async () => ({ ...computer })),
      updateMany: vi.fn(
        async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
          const stamp = args.where.updatedAt;
          if (stamp instanceof Date && stamp.getTime() !== computer.updatedAt.getTime())
            return { count: 0 };
          if (
            stamp &&
            typeof stamp === "object" &&
            "gte" in stamp &&
            "lt" in stamp &&
            (computer.updatedAt < (stamp as { gte: Date }).gte ||
              computer.updatedAt >= (stamp as { lt: Date }).lt)
          )
            return { count: 0 };
          if (typeof args.where.state === "string" && computer.state !== args.where.state)
            return { count: 0 };
          if (
            args.where.executionLeases &&
            leases.some((lease) => lease.expiresAt.getTime() > Date.now())
          )
            return { count: 0 };
          Object.assign(computer, args.data);
          return { count: 1 };
        },
      ),
    },
    computerExecutionLease: leaseTable,
    run: {
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    event: {
      create: vi.fn(async () => ({ seq: 1 })),
      findFirst: vi.fn(async () => null),
    },
    thread: { update: vi.fn(async () => ({ nextMessageSeq: 1, nextEventSeq: 1 })) },
    message: {
      findUnique: vi.fn(async () => null),
      create: vi.fn(async ({ data }: { data: unknown }) => ({ id: "m1", ...(data as object) })),
    },
    computerRun: {
      updateMany: vi.fn(async () => ({ count: 1 })),
      createMany: vi.fn(async () => ({ count: 1 })),
    },
    agentHome: { updateMany: vi.fn(async () => ({ count: 1 })) },
    botDeletion: { findMany: vi.fn(async () => []) },
    user: { findUnique: vi.fn(async () => null) },
  };
  const deps = {
    prisma: prisma as unknown as PrismaClient,
    sandbox: sandbox as unknown as SandboxProvider,
    home: { commit: vi.fn(async () => "rev-checkpoint") } as unknown as AgentHomeStore,
    jobs: jobs as unknown as JobPublisher,
    events: {
      notify: vi.fn(async () => undefined),
      append: vi.fn(async () => ({})),
    } as unknown as ThreadEvents,
  } as unknown as RoutineWatchTickDeps;
  return {
    computer,
    leases,
    deps,
    sleepDeps: deps,
    sandbox,
    jobs,
    execute,
    updateMany,
    prisma,
    watchStarted: watchStarted.promise,
    finishWatch,
    scheduledAt,
    target: { threadId: "thread-1", botId: "bot-1" },
    routine: {
      id: "routine-1",
      spaceId: "space-1",
      userId: "user-1",
      botId: "bot-1",
      name: "Inbox watch",
      threadId: "thread-1",
      watch,
      watchState: null,
    },
    routineActive: () => active,
  };
}

async function waitForGateOrAbort(gate: Promise<void>, signal: AbortSignal) {
  if (signal.aborted) throw signal.reason ?? new DOMException("aborted", "AbortError");
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(signal.reason ?? new DOMException("aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    gate.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, reject);
  });
}
