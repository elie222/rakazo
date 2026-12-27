import {
  runContinueJob,
  SandboxDamagedError,
  SandboxDiskTooLargeError,
  SandboxUnavailableError,
  SandboxUnresponsiveError,
} from "@rakazo/adapter-kit";
import {
  COMPUTER_DAMAGED_ERROR,
  COMPUTER_HOST_SWITCH_ERROR,
  COMPUTER_MEMORY_LIMIT_ERROR,
  COMPUTER_RECOVERY_REQUIRED_ERROR,
  COMPUTER_START_FAILED_ERROR,
} from "@rakazo/contracts";
import { MODEL_SIGN_IN_EXPIRED_ERROR, normalizeRunError } from "@rakazo/core";
import { databaseOutage } from "@rakazo/db";
import type { TestSink } from "@rakazo/logging";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ComputerBusyError,
  ComputerRecoveryRequiredError,
} from "../../computers/computer-lifecycle.js";
import { VaultKeyUnavailableError } from "../../secrets/bot-secrets.js";
import { returnHelperOutcome } from "../../tasks/background-helpers.js";
import { RunComputerFailedError } from "../assembly/run-computer.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import { resumeQuotaWait } from "../wakeups/wake-run.js";
import {
  failRunBeforeTurn,
  PausedTurnToolsUnavailableError,
  RUN_SETUP_FAILURE_REASON_MAX,
  requeueComputerRun,
  requeueInterruptedRun,
  retryRunSetup,
  startNextWaitingRun,
} from "./run-lifecycle.js";
import { notifyRun } from "./run-notifications.js";
import { RunOriginUnauthorizedError } from "./run-origin.js";

vi.mock("./run-notifications.js", () => ({ notifyRun: vi.fn(async () => undefined) }));
vi.mock("../../tasks/background-helpers.js", () => ({
  returnHelperOutcome: vi.fn(async () => undefined),
}));

function deps(...found: Array<{ id: string } | null>) {
  const findFirst = vi.fn(async () => found.shift() ?? null);
  const enqueue = vi.fn(async () => undefined);
  return {
    deps: { prisma: { run: { findFirst } }, jobs: { enqueue } } as unknown as ExecutorDeps,
    findFirst,
    enqueue,
  };
}

describe("starting the next run waiting for a bot's computer", () => {
  const due = (now: Date) => ({
    botId: "bot",
    id: { not: "finished" },
    OR: [
      { status: "queued", OR: [{ wakeAt: null }, { wakeAt: { lte: now } }] },
      { status: "waiting_takeover", wakeAt: { lte: now } },
    ],
  });
  const oldestFirst = [{ createdAt: "asc" }, { id: "asc" }];

  it("starts the oldest due run a person is waiting on, leaving failure backoff alone", async () => {
    const now = new Date("2026-10-28T12:00:00Z");
    vi.useFakeTimers({ now });
    try {
      const f = deps({ id: "person" });
      await startNextWaitingRun(f.deps, "bot", "finished");
      expect(f.findFirst).toHaveBeenCalledExactlyOnceWith({
        where: { ...due(now), trigger: { in: ["user", "follow_up", "reaction", "messaging"] } },
        orderBy: oldestFirst,
        select: { id: true },
      });
      expect(f.enqueue).toHaveBeenCalledExactlyOnceWith(runContinueJob("person"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts the oldest other due run when no person is waiting", async () => {
    const now = new Date("2026-10-28T12:00:00Z");
    vi.useFakeTimers({ now });
    try {
      const f = deps(null, { id: "routine" });
      await startNextWaitingRun(f.deps, "bot", "finished");
      expect(f.findFirst).toHaveBeenLastCalledWith({
        where: due(now),
        orderBy: oldestFirst,
        select: { id: true },
      });
      expect(f.enqueue).toHaveBeenCalledExactlyOnceWith(runContinueJob("routine"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("does nothing when no run is waiting", async () => {
    const f = deps();
    await startNextWaitingRun(f.deps, "bot", "finished");
    expect(f.enqueue).not.toHaveBeenCalled();
  });
});

describe("parking a run until its bot's computer is released", () => {
  function parking() {
    // The first write is for a run whose takeover was already answered; none here.
    const updateMany = vi.fn(async () => ({ count: 1 })).mockResolvedValueOnce({ count: 0 });
    const enqueue = vi.fn(async () => undefined);
    return {
      deps: {
        prisma: {
          $transaction: async (fn: (tx: unknown) => unknown) =>
            fn({ run: { updateMany }, attempt: { updateMany: vi.fn() } }),
        },
        jobs: { enqueue },
      } as unknown as ExecutorDeps,
      updateMany,
      enqueue,
    };
  }

  it("leaves both queued runs and due takeover steering runs wakeable on release", async () => {
    const now = new Date("2026-11-01T12:00:00Z");
    vi.useFakeTimers({ now });
    try {
      const queued = parking();
      await requeueComputerRun(queued.deps, "run", "worker", 3, null, false, true);
      expect(queued.updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: "queued", wakeAt: now }),
        }),
      );
      expect(queued.enqueue).not.toHaveBeenCalled();

      const held = parking();
      await requeueComputerRun(held.deps, "run", "worker", 3, null, true, true);
      expect(held.updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: "waiting_takeover", wakeAt: now }),
        }),
      );
      expect(held.enqueue).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("requeueing an interrupted run", () => {
  function runStore(initial: { status: string; checkpoint: string | null }) {
    const row = {
      id: "run-1",
      leaseOwner: "worker-1" as string | null,
      leaseFence: 2,
      leaseExpiresAt: new Date("2026-11-01T12:05:00Z") as Date | null,
      wakeAt: null as Date | null,
      error: null as string | null,
      ...initial,
    };
    const matchesWhere = (where: Record<string, unknown>): boolean => {
      if (where.id !== undefined && where.id !== row.id) return false;
      if (where.status !== undefined && where.status !== row.status) return false;
      if (where.leaseOwner !== undefined && where.leaseOwner !== row.leaseOwner) return false;
      if (where.leaseFence !== undefined && where.leaseFence !== row.leaseFence) return false;
      if (where.checkpoint !== undefined) {
        if (where.checkpoint === null) {
          if (row.checkpoint !== null) return false;
        } else if (typeof where.checkpoint === "object" && where.checkpoint !== null) {
          const cond = where.checkpoint as { in?: string[]; notIn?: string[] };
          if (cond.in && !cond.in.includes(row.checkpoint ?? "")) return false;
          if (cond.notIn?.includes(row.checkpoint ?? "")) return false;
        }
      }
      if (Array.isArray(where.OR)) {
        if (!where.OR.some((clause) => matchesWhere(clause as Record<string, unknown>)))
          return false;
      }
      return true;
    };
    const updateMany = vi.fn(
      async ({
        where,
        data,
      }: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      }) => {
        if (!matchesWhere(where)) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    );
    const enqueue = vi.fn(async () => undefined);
    const bot = {
      id: "bot-1",
      spaceId: "space-1",
      modelProvider: "openai",
      modelId: "gpt-5",
      modelCredentialId: "cred-1",
    };
    const tx = {
      $queryRaw: vi.fn(async (strings: TemplateStringsArray) =>
        strings.join("").includes("FROM bots") ? [bot] : [{ id: "thread-1" }],
      ),
      attempt: { updateMany: vi.fn() },
      run: { updateMany, findUnique: vi.fn(async () => row) },
      thread: { update: vi.fn(async () => ({ nextEventSeq: 1 })) },
      event: { create: vi.fn(async () => ({ seq: 1 })) },
    };
    const prisma = {
      run: { updateMany },
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    };
    const deps = {
      prisma,
      jobs: { enqueue },
      events: { notify: vi.fn(async () => undefined) },
    } as unknown as ExecutorDeps;
    return { row, deps, bot, enqueue };
  }

  it("keeps an interrupted takeover-held turn in waiting_takeover with its wake time", async () => {
    const wakeAt = new Date("2026-11-01T12:00:05Z");
    const store = runStore({ status: "running", checkpoint: null });

    const requeued = await requeueInterruptedRun(
      store.deps,
      "run-1",
      "worker-1",
      2,
      wakeAt,
      undefined,
      true,
    );

    expect(requeued).toBe(true);
    expect(store.row).toMatchObject({
      status: "waiting_takeover",
      checkpoint: null,
      wakeAt,
      leaseOwner: null,
      leaseExpiresAt: null,
    });
    expect(store.enqueue).toHaveBeenCalledExactlyOnceWith({
      ...runContinueJob("run-1"),
      availableAt: wakeAt,
      keepExisting: true,
    });
  });

  it("queues a takeover-held turn when the user already answered takeover mid-turn", async () => {
    const wakeAt = new Date("2026-11-01T12:00:05Z");
    const store = runStore({ status: "running", checkpoint: "takeover" });

    const requeued = await requeueInterruptedRun(
      store.deps,
      "run-1",
      "worker-1",
      2,
      wakeAt,
      undefined,
      true,
    );

    expect(requeued).toBe(true);
    expect(store.row).toMatchObject({
      status: "queued",
      checkpoint: "takeover",
      wakeAt,
      leaseOwner: null,
    });
  });

  it("preserves a takeover answer checkpoint during a quota wait handback", async () => {
    const wakeAt = new Date("2026-11-01T12:05:00Z");
    const store = runStore({ status: "running", checkpoint: "takeover-skipped" });

    const requeued = await requeueInterruptedRun(
      store.deps,
      "run-1",
      "worker-1",
      2,
      wakeAt,
      { threadId: "thread-1", bot: store.bot },
      true,
    );

    expect(requeued).toBe(true);
    expect(store.row).toMatchObject({
      status: "queued",
      checkpoint: "takeover-skipped",
      wakeAt,
      leaseOwner: null,
    });
  });

  it("wakes both waiting_takeover and answered takeover quota waits on a model switch", async () => {
    const now = new Date("2026-11-01T12:00:00Z");
    vi.useFakeTimers({ now });
    try {
      const updateManyAndReturn = vi
        .fn()
        .mockResolvedValueOnce([{ id: "held-run" }])
        .mockResolvedValueOnce([{ id: "answered-run" }]);
      const enqueue = vi.fn(async () => undefined);
      await resumeQuotaWait(
        {
          prisma: { run: { updateManyAndReturn } } as unknown as ExecutorDeps["prisma"],
          jobs: { enqueue } as unknown as ExecutorDeps["jobs"],
        },
        { spaceId: "space-1", userId: "user-1" },
        "bot-1",
      );

      expect(updateManyAndReturn).toHaveBeenNthCalledWith(1, {
        where: {
          botId: "bot-1",
          spaceId: "space-1",
          userId: "user-1",
          modelPinned: false,
          status: { in: ["queued", "waiting_takeover"] },
          checkpoint: "quota",
        },
        data: { wakeAt: now, checkpoint: null },
        select: { id: true },
      });
      expect(updateManyAndReturn).toHaveBeenNthCalledWith(2, {
        where: {
          botId: "bot-1",
          spaceId: "space-1",
          userId: "user-1",
          modelPinned: false,
          status: "queued",
          checkpoint: { in: ["takeover", "takeover-skipped"] },
          wakeAt: { gt: now },
        },
        data: { wakeAt: now },
        select: { id: true },
      });
      expect(enqueue).toHaveBeenCalledWith({
        ...runContinueJob("held-run"),
        keepExisting: true,
      });
      expect(enqueue).toHaveBeenCalledWith({
        ...runContinueJob("answered-run"),
        keepExisting: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("failing a run before its turn", () => {
  it("brings a background helper's failure back to its chat instead of pushing a notice", async () => {
    const finalizeRun = vi.fn(async () => ({ continuationRunId: null }));
    const deps = { events: { finalizeRun } } as unknown as ExecutorDeps;
    const run = (trigger: string) => ({
      id: `${trigger}-run`,
      spaceId: "space",
      userId: "user",
      botId: "bot",
      threadId: "thread",
      taskId: "task",
      trigger,
    });
    const lease = { attemptId: "attempt", workerId: "worker", fence: 1 };

    await failRunBeforeTurn(deps, run("helper"), "Chief", lease, "model not connected");
    expect(returnHelperOutcome).toHaveBeenCalledExactlyOnceWith(deps, run("helper"), {
      status: "failed",
      text: "model not connected",
    });
    expect(notifyRun).not.toHaveBeenCalled();

    await failRunBeforeTurn(deps, run("user"), "Chief", lease, "model not connected");
    expect(notifyRun).toHaveBeenCalledOnce();
    expect(returnHelperOutcome).toHaveBeenCalledOnce();
  });
});

it("offers a reply again only when an expired sign-in stopped its first start", async () => {
  const finalizeRun = vi.fn(async () => null);
  const deps = { events: { finalizeRun } } as unknown as ExecutorDeps;
  const run = {
    id: "run",
    spaceId: "space",
    userId: "user",
    botId: "bot",
    threadId: "thread",
    taskId: "task",
    trigger: "user",
  };
  const retryable = async (message: string, fence: number) => {
    await failRunBeforeTurn(deps, run, "Chief", { attemptId: "a", workerId: "w", fence }, message);
    return finalizeRun.mock.lastCall;
  };
  const offers = (value: boolean) => [expect.objectContaining({ retryable: value })];
  expect(await retryable(MODEL_SIGN_IN_EXPIRED_ERROR, 1)).toEqual(offers(true));
  // A later attempt may follow one that already used tools.
  expect(await retryable(MODEL_SIGN_IN_EXPIRED_ERROR, 2)).toEqual(offers(false));
  expect(await retryable("model not connected", 1)).toEqual(offers(false));
});

describe("retrying a run whose setup failed", () => {
  const SECRET = "hunter2-setup-secret";
  const RETRYING = "Run setup failed; retrying";
  const run = {
    id: "run-1",
    spaceId: "space-1",
    userId: "user-1",
    botId: "bot-1",
    threadId: "thread-1",
    taskId: "task-1",
    trigger: "user",
  };
  const databaseDown = () => new Error("Connection terminated unexpectedly");
  let sink: TestSink;

  beforeEach(() => {
    sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
  });
  afterEach(() => {
    // The outage is shared by the process; a later test must not start inside this one's.
    databaseOutage.succeeded();
    installLogger(createLogger({ service: "test", level: "off", sinks: [] }));
  });

  async function retry(
    setupError: unknown,
    options: {
      leaseValid?: boolean;
      findBot?: () => Promise<{ name: string }>;
      run?: Partial<typeof run> & { routineId?: string };
      findRoutine?: () => Promise<unknown>;
    } = {},
  ) {
    const requeueRun = vi.fn(async (_: { data: { error: string | null } }) => ({ count: 1 }));
    const recordAttempt = vi.fn(async (_: { data: { status: string; error: string | null } }) => ({
      id: "attempt-1",
    }));
    const priorAttempts = vi.fn(async () => []);
    const findRoutine = vi.fn(options.findRoutine ?? (async () => null));
    const finalizeRun = vi.fn(async (_: { outcome: string; error: string }) => ({
      continuationRunId: null,
    }));
    const deps = {
      prisma: {
        $transaction: async (fn: (tx: unknown) => unknown) => fn(deps.prisma),
        run: { updateMany: requeueRun },
        attempt: { update: recordAttempt, findMany: priorAttempts },
        bot: { findUnique: vi.fn(options.findBot ?? (async () => ({ name: "Chief" }))) },
        routine: { findUnique: findRoutine },
      },
      jobs: { enqueue: vi.fn(async () => undefined) },
      events: { finalizeRun },
    } as unknown as ExecutorDeps;
    await retryRunSetup(
      deps,
      { ...run, ...options.run },
      { id: "attempt-1", workerId: "worker", fence: 2 },
      {
        resumeCheckpoint: null,
        heldForTakeover: false,
        dispatchHandedOff: true,
        leaseValid: options.leaseValid ?? true,
        secrets: [SECRET],
      },
      setupError,
    );
    return {
      attempt: recordAttempt.mock.calls[0]?.[0].data,
      runError: requeueRun.mock.calls[0]?.[0].data.error,
      failedWith: finalizeRun.mock.calls[0]?.[0].error,
      requeueRun,
      priorAttempts,
      findRoutine,
      ended: finalizeRun.mock.calls[0]?.[0],
      logged: sink.events.filter((event) => event.message === "run.setup_failed"),
    };
  }

  it("records the redacted reason on the attempt and leaves the run's own text alone", async () => {
    const failed = await retry(new Error(`The model provider rejected the key ${SECRET}`));

    expect(failed.attempt).toMatchObject({
      status: "setup_failed",
      error: "The model provider rejected the key [redacted]",
    });
    expect(failed.runError).toBe(RETRYING);
    expect(failed.priorAttempts).toHaveBeenCalledOnce();
  });

  it.each([
    ["a damaged computer", () => new SandboxDamagedError(), COMPUTER_DAMAGED_ERROR],
    [
      "a computer waiting for Recover",
      () => new ComputerRecoveryRequiredError(),
      COMPUTER_RECOVERY_REQUIRED_ERROR,
    ],
    [
      "a damaged computer whose rollback also failed",
      () => new AggregateError([new SandboxDamagedError(), new Error("stop refused")], "both"),
      COMPUTER_DAMAGED_ERROR,
    ],
  ])("ends the run at once for %s, saying to Recover it", async (_name, error, message) => {
    const failed = await retry(error());

    expect(failed.failedWith).toBe(message);
    expect(failed.requeueRun).not.toHaveBeenCalled();
    expect(failed.priorAttempts).not.toHaveBeenCalled();
    expect(failed.logged).toEqual([expect.objectContaining({ level: "warn" })]);
  });

  it("ends a delegated run immediately when its conversation no longer authorizes it", async () => {
    const error = new RunOriginUnauthorizedError();
    const failed = await retry(error);

    expect(failed.ended).toMatchObject({ outcome: "failed", error: error.message });
    expect(failed.requeueRun).not.toHaveBeenCalled();
    expect(failed.priorAttempts).not.toHaveBeenCalled();
    expect(failed.logged).toEqual([expect.objectContaining({ level: "warn" })]);
  });

  it("names the computer, not the model, when the run's computer did not start", async () => {
    const failed = await retry(
      new RunComputerFailedError(
        new Error("could not prepare computer desktop tools", {
          cause: new Error("exit 100: E: Could not get lock /var/lib/dpkg/lock-frontend"),
        }),
      ),
    );

    expect(failed.attempt?.error).toBe(COMPUTER_START_FAILED_ERROR);
    expect(normalizeRunError(COMPUTER_START_FAILED_ERROR).summary).toBe(
      COMPUTER_START_FAILED_ERROR,
    );
    expect(failed.runError).toBe(RETRYING);
    expect(failed.logged).toEqual([
      expect.objectContaining({
        level: "error",
        error: expect.objectContaining({ message: "could not prepare computer desktop tools" }),
      }),
    ]);
  });

  it.each([COMPUTER_MEMORY_LIMIT_ERROR, COMPUTER_HOST_SWITCH_ERROR])(
    "keeps the actionable start refusal %s",
    async (message) => {
      const failed = await retry(new RunComputerFailedError(new Error(message)));
      expect(failed.attempt?.error).toBe(message);
    },
  );

  it("classifies a run's failed computer start by its cause", async () => {
    const failed = await retry(new RunComputerFailedError(new SandboxUnavailableError()));

    expect(failed.logged).toEqual([expect.objectContaining({ level: "warn" })]);
    expect(failed.attempt?.error).toBe(COMPUTER_START_FAILED_ERROR);
  });

  it("stores no more of a long reason than the limit", async () => {
    const failed = await retry(new Error("x".repeat(RUN_SETUP_FAILURE_REASON_MAX * 3)));

    expect(failed.attempt?.error).toBe("x".repeat(RUN_SETUP_FAILURE_REASON_MAX));
  });

  it.each([
    ["whose system is damaged", () => new SandboxDamagedError()],
    ["too large to start", () => new SandboxDiskTooLargeError()],
  ])("ends the run at once, with a warning, for a computer %s", async (_name, error) => {
    const failure = error();
    const ended = await retry(failure);

    expect(ended.ended).toMatchObject({ outcome: "failed", error: failure.message });
    expect(ended.runError).toBeUndefined();
    expect(ended.logged).toEqual([expect.objectContaining({ level: "warn" })]);
    expect(ended.findRoutine).not.toHaveBeenCalled();
  });

  it("checks the routine failure streak when a routine run fails setup with an oversized disk", async () => {
    const ended = await retry(new SandboxDiskTooLargeError(), {
      run: { trigger: "routine", routineId: "routine-1" },
    });

    expect(ended.ended).toMatchObject({ outcome: "failed" });
    expect(ended.findRoutine).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "routine-1" } }),
    );
  });

  it("waits out a database outage while ending the run", async () => {
    const findBot = vi
      .fn<() => Promise<{ name: string }>>()
      .mockRejectedValueOnce(databaseDown())
      .mockResolvedValue({ name: "Chief" });
    const failure = new SandboxDamagedError();
    const ended = await retry(failure, { findBot });

    expect(findBot).toHaveBeenCalledTimes(2);
    expect(ended.ended).toMatchObject({ outcome: "failed", error: failure.message });
  });

  it.each([
    ["a computer busy with another run", () => new ComputerBusyError()],
    ["a database outage", databaseDown],
  ])("records no reason, counts nothing and stays quiet for %s", async (_name, error) => {
    const waiting = await retry(error());

    expect(waiting.attempt).toMatchObject({ status: "setup_failed", error: null });
    expect(waiting.runError).toBeNull();
    expect(waiting.priorAttempts).not.toHaveBeenCalled();
    expect(waiting.logged).toEqual([]);
  });

  it.each([
    ["an unexpected failure", () => new Error(`boom ${SECRET}`), true, "error"],
    ["a computer that did not start", () => new SandboxUnavailableError(), true, "warn"],
    [
      "an unreachable computer provider",
      () => new SandboxUnresponsiveError(`unreachable ${SECRET}`),
      true,
      "warn",
    ],
    [
      "an unavailable key manager",
      () => new VaultKeyUnavailableError(new Error(`outage ${SECRET}`)),
      true,
      "warn",
    ],
    [
      "a paused turn's tool going offline",
      () => new PausedTurnToolsUnavailableError(),
      true,
      "warn",
    ],
    ["setup a lost lease aborted", () => new Error(`aborted ${SECRET}`), false, "warn"],
  ] as const)("logs %s with the run's fields", async (_name, error, leaseValid, level) => {
    const failure = error();
    const failed = await retry(failure, { leaseValid });

    expect(failed.logged).toEqual([
      expect.objectContaining({
        level,
        "run.id": "run-1",
        "space.id": "space-1",
        "thread.id": "thread-1",
        "bot.id": "bot-1",
        error: expect.objectContaining({ name: failure.name }),
      }),
    ]);
    expect(JSON.stringify(sink.events)).not.toContain(SECRET);
  });
});
