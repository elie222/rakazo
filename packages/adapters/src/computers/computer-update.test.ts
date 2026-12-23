import {
  SandboxAllowanceUsedError,
  SandboxProviderAccountError,
  SandboxRateLimitError,
  SandboxUnavailableError,
  SandboxUnresponsiveError,
  WorkspaceTooLargeError,
} from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as ComputerIdleModule from "./computer-idle.js";
import { announceUnsavedHome } from "./computer-idle.js";
import type * as ComputerLifecycleModule from "./computer-lifecycle.js";
import { replaceComputer } from "./computer-lifecycle.js";
import {
  computerUpdateView,
  performComputerUpdate,
  queueComputerUpdate,
  reconcileComputerUpdates,
} from "./computer-update.js";

vi.mock("./computer-lifecycle.js", async (original) => ({
  ...(await original<typeof ComputerLifecycleModule>()),
  replaceComputer: vi.fn(),
}));
vi.mock("./computer-idle.js", async (original) => ({
  ...(await original<typeof ComputerIdleModule>()),
  announceUnsavedHome: vi.fn(async () => {}),
}));
const replacement = vi.mocked(replaceComputer);
afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  installLogger(createLogger({ service: "test", level: "off", sinks: [] }));
});
type Match = { status: string; updatedAt?: { lt: Date } };
type Where = Match | { OR: Match[] };
function fixture(status = "queued") {
  const row = {
    id: "update-1",
    computerId: "computer-1",
    botId: "bot-1",
    action: "update",
    status,
    stage: "preparing",
    updatedAt: new Date(0),
    computer: {
      id: "computer-1",
      kind: "fake",
      scope: "team",
      spaceId: "space",
      userId: "user",
      providerRef: "provider-1",
      bots: [{ id: "bot-1", name: "Writer" }],
    },
  };
  const rows = [row];
  const computer = {
    updateMany: vi.fn(async () => ({ count: 1 })),
    findFirst: vi.fn(async () => null),
    findUniqueOrThrow: vi.fn(async () => row.computer),
  };
  const computerUpdate = {
    create: vi.fn(async () => row),
    findUnique: vi.fn(async () => row),
    findUniqueOrThrow: vi.fn(async () => row),
    findMany: vi.fn(async ({ where, take }: { where: Where; take: number }) =>
      rows
        .filter((each) =>
          ("OR" in where ? where.OR : [where]).some(
            (match) =>
              match.status === each.status &&
              (!match.updatedAt || each.updatedAt < match.updatedAt.lt),
          ),
        )
        .sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime())
        .slice(0, take)
        .map((each) => ({ ...each })),
    ),
    updateMany: vi.fn(async ({ where, data }) => {
      const target = where.id ? rows.find((each) => each.id === where.id) : row;
      if (!target) return { count: 0 };
      if (
        where.status &&
        (typeof where.status === "string"
          ? where.status !== target.status
          : !where.status.in.includes(target.status))
      )
        return { count: 0 };
      if (where.updatedAt && where.updatedAt.getTime() !== target.updatedAt.getTime())
        return { count: 0 };
      Object.assign(target, data);
      return { count: 1 };
    }),
  };
  const prisma = {
    $queryRaw: vi.fn(async () => []),
    space: { findUnique: vi.fn(async () => null) },
    computer,
    bot: { findFirst: vi.fn(async () => ({ userId: "user" })) },
    computerUpdate,
    $transaction: vi.fn(async (fn) => fn(prisma)),
  };
  const jobs = { enqueue: vi.fn(async () => {}) };
  const events = { publishSpaceChange: vi.fn(async (_spaceId: string, _kind: string) => {}) };
  const deps = { prisma, jobs, events } as unknown as Parameters<typeof performComputerUpdate>[0];
  return { row, rows, computer, computerUpdate, deps, jobs, events };
}
describe("computerUpdateView", () => {
  it("names a member's own computer after its private bot", () => {
    expect(
      computerUpdateView({
        action: "update",
        id: "update-1",
        botId: "bot-1",
        status: "queued",
        stage: "preparing",
        computer: { scope: "member", bots: [], memberBot: { id: "bot-1", name: "Helper" } },
      }),
    ).toMatchObject({ botId: "bot-1", name: "Helper" });
  });
});

describe("background computer maintenance", () => {
  it("persists stages and releases its reservation only after completion; redelivery is harmless", async () => {
    const { row, computer, deps, jobs } = fixture();
    replacement.mockImplementationOnce(async (_deps, _id, _mode, _ctx, _holder, progress) => {
      for (const stage of ["saving", "recreating", "restoring", "reconnecting"] as const)
        await progress?.(stage);
      return {} as Awaited<ReturnType<typeof replaceComputer>>;
    });
    await performComputerUpdate(deps, row.id);
    expect(row).toMatchObject({ status: "completed", stage: "reconnecting" });
    expect(computer.updateMany).toHaveBeenCalledWith({
      where: { id: row.computerId, maintenanceId: row.id },
      data: { maintenanceId: null },
    });
    expect(jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ replaceKey: `computer.sleep:${row.computerId}` }),
    );
    await performComputerUpdate(deps, row.id);
    expect(replacement).toHaveBeenCalledOnce();
  });
  it("signals the Space when the update starts, at each stage, and when it ends", async () => {
    const { row, deps, events } = fixture();
    const signalledAt: string[] = [];
    events.publishSpaceChange.mockImplementation(async (spaceId) => {
      expect(spaceId).toBe("space");
      signalledAt.push(`${row.status}:${row.stage}`);
    });
    replacement.mockImplementationOnce(async (_deps, _id, _mode, _ctx, _holder, progress) => {
      for (const stage of ["saving", "recreating"] as const) await progress?.(stage);
      return {} as Awaited<ReturnType<typeof replaceComputer>>;
    });
    await performComputerUpdate(deps, row.id);
    expect(signalledAt).toEqual([
      "running:preparing",
      "running:saving",
      "running:recreating",
      "completed:recreating",
    ]);
    await performComputerUpdate(deps, row.id);
    expect(events.publishSpaceChange).toHaveBeenCalledTimes(4);
  });
  it("signals the Space only when reconciliation changes an update", async () => {
    const { row, deps, events } = fixture();
    await reconcileComputerUpdates(deps);
    expect(events.publishSpaceChange).not.toHaveBeenCalled();
    row.status = "running";
    await reconcileComputerUpdates(deps);
    expect(row.status).toBe("interrupted");
    expect(events.publishSpaceChange).toHaveBeenCalledExactlyOnceWith("space", "computerUpdates");
  });
  it("still signals committed reconciliation changes when a later step fails", async () => {
    const { row, rows, deps, events, jobs } = fixture("running");
    rows.push({ ...row, id: "update-2", status: "queued" });
    jobs.enqueue.mockRejectedValueOnce(new Error("queue unavailable"));
    await expect(reconcileComputerUpdates(deps)).rejects.toThrow("queue unavailable");
    expect(row.status).toBe("interrupted");
    expect(events.publishSpaceChange).toHaveBeenCalledExactlyOnceWith("space", "computerUpdates");
  });
  it("records a failure without exposing the provider error or replaying replacement", async () => {
    const { row, deps } = fixture();
    replacement.mockRejectedValueOnce(new Error("provider-private-detail"));
    await performComputerUpdate(deps, row.id);
    expect(row.status).toBe("failed");
    expect(JSON.stringify(row)).not.toContain("provider-private-detail");
    await performComputerUpdate(deps, row.id);
    expect(replacement).toHaveBeenCalledOnce();
  });
  it.each([
    ["a spent computer allowance", new SandboxAllowanceUsedError(), "warn"],
    ["a provider outage", new SandboxUnresponsiveError("provider down"), "error"],
    ["a provider rate limit", new SandboxRateLimitError(), "warn"],
    ["a computer that did not start", new SandboxUnavailableError(), "error"],
    ["an unpaid provider account", new SandboxProviderAccountError(), "error"],
  ])("records %s as a %s", async (_, error, level) => {
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    const { row, deps } = fixture();
    replacement.mockRejectedValueOnce(error);
    await performComputerUpdate(deps, row.id);
    expect(row.status).toBe("failed");
    const logged = sink.events.filter((event) => event.message === "computer update failed");
    expect(logged.map((event) => event.level)).toEqual([level]);
    expect(logged[0]).toMatchObject({
      computerId: row.computerId,
      "computer.id": row.computerId,
      "bot.id": row.botId,
      action: row.action,
    });
  });
  it.each(["update", "recover"])(
    "reports a final %s wait failure once with correlation ids",
    async (action) => {
      const sink = createTestSink();
      installLogger(createLogger({ service: "test", sinks: [sink] }));
      const { row, deps } = fixture();
      row.action = action;
      replacement.mockRejectedValueOnce(new SandboxUnavailableError());
      await performComputerUpdate(deps, row.id);
      await performComputerUpdate(deps, row.id);
      expect(row.status).toBe("failed");
      expect(sink.events.filter((event) => event.level === "error")).toEqual([
        expect.objectContaining({
          message: "computer update failed",
          "computer.id": row.computerId,
          "bot.id": row.botId,
          action,
        }),
      ]);
    },
  );
  it.each([
    [
      new SandboxUnavailableError({ cause: new Error("unrecognized private prose") }),
      "provider_unavailable",
    ],
    [
      new SandboxUnresponsiveError("unrecognized private prose", {
        cause: new Error("nested private prose"),
      }),
      "provider_unresponsive",
    ],
  ])(
    "reports a fixed provider failure without its text or cause chain (%s)",
    async (error, reason) => {
      const sink = createTestSink();
      installLogger(createLogger({ service: "test", sinks: [sink] }));
      const { row, deps } = fixture();
      replacement.mockRejectedValueOnce(error);
      await performComputerUpdate(deps, row.id);
      const failures = sink.events.filter((event) => event.level === "error");
      expect(failures).toEqual([
        expect.objectContaining({
          message: "computer update failed",
          reason,
          "computer.id": row.computerId,
          "bot.id": row.botId,
          "error.fingerprint": ["computer.update", "update", reason],
          "error.details": JSON.stringify({ action: "update", reason }),
        }),
      ]);
      expect(failures[0]).not.toHaveProperty("error");
      expect(JSON.stringify(sink.events)).not.toContain("private prose");
    },
  );

  it("tells the bots of a computer left running because its files are too large to save", async () => {
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    const { row, deps, computer } = fixture();
    computer.findFirst.mockResolvedValueOnce({ id: row.computerId } as never);
    const error = new WorkspaceTooLargeError("files");
    replacement.mockRejectedValueOnce(error);
    await performComputerUpdate(deps, row.id);
    expect(row.status).toBe("failed");
    expect(computer.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: row.computerId, state: "running", providerRef: "provider-1" },
      }),
    );
    expect(announceUnsavedHome).toHaveBeenCalledExactlyOnceWith(deps, row.computer, error);
    const logged = sink.events.filter((event) => event.message === "computer update failed");
    expect(logged.map((event) => event.level)).toEqual(["warn"]);
  });
  it("reports a too-large home as a failure once the computer is no longer running", async () => {
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    const { row, deps } = fixture();
    replacement.mockRejectedValueOnce(new WorkspaceTooLargeError("bytes"));
    await performComputerUpdate(deps, row.id);
    expect(row.status).toBe("failed");
    expect(announceUnsavedHome).not.toHaveBeenCalled();
    const logged = sink.events.filter((event) => event.message === "computer update failed");
    expect(logged.map((event) => event.level)).toEqual(["error"]);
  });
  it("still records the failure when it cannot tell whether the computer runs", async () => {
    const { row, deps, computer } = fixture();
    computer.findFirst.mockRejectedValueOnce(new Error("database unavailable"));
    replacement.mockRejectedValueOnce(new WorkspaceTooLargeError("bytes"));
    await performComputerUpdate(deps, row.id);
    expect(row.status).toBe("failed");
    expect(announceUnsavedHome).not.toHaveBeenCalled();
  });
  it("still records the failure when the too-large note cannot be posted", async () => {
    const { row, deps, computer } = fixture();
    computer.findFirst.mockResolvedValueOnce({ id: row.computerId } as never);
    vi.mocked(announceUnsavedHome).mockRejectedValueOnce(new Error("database unavailable"));
    replacement.mockRejectedValueOnce(new WorkspaceTooLargeError("bytes"));
    await performComputerUpdate(deps, row.id);
    expect(row.status).toBe("failed");
  });
  it("posts no note for other failures", async () => {
    const { row, deps } = fixture();
    replacement.mockRejectedValueOnce(new SandboxUnresponsiveError("provider down"));
    await performComputerUpdate(deps, row.id);
    expect(announceUnsavedHome).not.toHaveBeenCalled();
  });
  it("checks the computer for idle sleep again after a failed update", async () => {
    const { row, deps, jobs } = fixture();
    replacement.mockRejectedValueOnce(new Error("checkpoint upload failed"));
    await performComputerUpdate(deps, row.id);
    expect(row.status).toBe("failed");
    expect(jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ replaceKey: `computer.sleep:${row.computerId}` }),
    );
  });
  it("republishes queued intent after an enqueue failure", async () => {
    const { row, deps, jobs } = fixture();
    jobs.enqueue.mockRejectedValueOnce(new Error("offline"));
    await queueComputerUpdate(deps, row.computerId, row.botId);
    await reconcileComputerUpdates(deps);
    expect(jobs.enqueue).toHaveBeenCalledTimes(2);
    expect(replacement).not.toHaveBeenCalled();
  });
  it("keeps an interrupted worker reserved instead of repeating a destructive step", async () => {
    const { row, deps, computer } = fixture("running");
    await reconcileComputerUpdates(deps);
    expect(row.status).toBe("interrupted");
    expect(computer.updateMany).not.toHaveBeenCalled();
    expect(replacement).not.toHaveBeenCalled();
  });
  it("releases an interrupted reservation only after the worker has settled", async () => {
    const { row, deps, computer } = fixture();
    const pending = deferred();
    replacement.mockImplementationOnce(async (_deps, _id, _mode, _ctx, _holder, progress) => {
      await pending.promise;
      await progress?.("recreating");
      return {} as Awaited<ReturnType<typeof replaceComputer>>;
    });
    const work = performComputerUpdate(deps, row.id);
    await vi.waitFor(() => expect(replacement).toHaveBeenCalled());
    await reconcileComputerUpdates(deps);
    expect(row.status).toBe("interrupted");
    expect(computer.updateMany).not.toHaveBeenCalled();
    pending.resolve();
    await work;
    expect(row.status).toBe("failed");
    expect(computer.updateMany).toHaveBeenCalledOnce();
  });
  it("frees a computer whose interrupted update never settled", async () => {
    const { row, deps, computer, jobs } = fixture("interrupted");
    row.updatedAt = new Date(Date.now() - 61 * 60_000);
    await reconcileComputerUpdates(deps);
    expect(row.status).toBe("failed");
    expect(computer.updateMany).toHaveBeenLastCalledWith({
      where: { id: row.computerId, maintenanceId: row.id },
      data: { maintenanceId: null },
    });
    expect(jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ replaceKey: `computer.sleep:${row.computerId}` }),
    );
  });
  it("keeps a recently interrupted update reserved", async () => {
    const { row, deps, computer, jobs } = fixture("interrupted");
    row.updatedAt = new Date(Date.now() - 59 * 60_000);
    await reconcileComputerUpdates(deps);
    expect(row.status).toBe("interrupted");
    expect(computer.updateMany).not.toHaveBeenCalled();
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });
  it("keeps the outcome of a worker that settles before the release", async () => {
    const { row, deps, computer, computerUpdate, jobs } = fixture("interrupted");
    row.updatedAt = new Date(Date.now() - 61 * 60_000);
    const select = computerUpdate.findMany.getMockImplementation();
    let selected = 0;
    computerUpdate.findMany.mockImplementation(async (args) => {
      const found = (await select?.(args)) ?? [];
      selected += found.length;
      if (found.length) Object.assign(row, { status: "completed", updatedAt: new Date() });
      return found;
    });
    await reconcileComputerUpdates(deps);
    expect(selected).toBe(1);
    expect(row.status).toBe("completed");
    expect(computer.updateMany).not.toHaveBeenCalled();
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it("reaches stale and abandoned updates behind a backlog of queued ones", async () => {
    const { row, rows, deps, jobs } = fixture("interrupted");
    row.updatedAt = new Date(Date.now() - 61 * 60_000);
    const reserving = { ...row, id: "update-2", status: "reserving", updatedAt: new Date(1) };
    rows.push(reserving);
    for (let i = 0; i < 101; i++)
      rows.push({ ...row, id: `queued-${i}`, status: "queued", updatedAt: new Date(0) });
    await reconcileComputerUpdates(deps);
    expect(row.status).toBe("failed");
    expect(reserving.status).toBe("failed");
    expect(jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: "computer.update", payload: { updateId: "queued-0" } }),
    );
  });

  it("frees an abandoned update even when republishing a queued one fails", async () => {
    const { row, rows, deps, jobs } = fixture("interrupted");
    row.updatedAt = new Date(Date.now() - 61 * 60_000);
    rows.push({ ...row, id: "queued-0", status: "queued", updatedAt: new Date(0) });
    jobs.enqueue.mockRejectedValue(new Error("queue unavailable"));
    await expect(reconcileComputerUpdates(deps)).rejects.toThrow("queue unavailable");
    expect(row.status).toBe("failed");
  });

  it("rejects a busy computer before publishing an operation", async () => {
    const { row, deps, computer, jobs } = fixture();
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    computer.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(queueComputerUpdate(deps, row.computerId, row.botId)).rejects.toThrow(
      "Computer is busy",
    );
    expect(jobs.enqueue).not.toHaveBeenCalled();
    expect(sink.events).toContainEqual(
      expect.objectContaining({
        message: "computer.maintenance_refused",
        "computer.id": row.computerId,
        "bot.id": row.botId,
        action: "update",
        reason: "maintenance_claim_refused",
      }),
    );
  });

  it("explains why recovery has to wait for an in-flight shutdown", async () => {
    const { row, deps, computer, computerUpdate, jobs } = fixture();
    computer.findUniqueOrThrow.mockResolvedValueOnce(
      Object.assign(row.computer, { state: "suspending" }),
    );
    await expect(queueComputerUpdate(deps, row.computerId, row.botId, "recover")).rejects.toThrow(
      "The computer is still shutting down. Try again after it stops.",
    );
    expect(computerUpdate.create).not.toHaveBeenCalled();
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it("claims maintenance and an idle takeover together, then revokes before publishing", async () => {
    const harness = takeoverQueue();
    let revoked = false;
    harness.setScreenControl.mockImplementation(async () => {
      revoked = true;
    });
    harness.jobs.enqueue.mockImplementation(async () => {
      expect(revoked).toBe(true);
    });

    await queueComputerUpdate(harness.deps, "computer-1", "bot-1");

    expect(harness.computer.updateMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: expect.objectContaining({
          controlHolder: "user",
          controlBotId: "bot-1",
          controlLeaseId: "lease-1",
        }),
        data: { controlHolder: "none" },
      }),
    );
    expect(harness.computer.updateMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: expect.objectContaining({
          controlHolder: { not: "user" },
          controlLeaseId: "lease-1",
        }),
        data: { maintenanceId: "update-1" },
      }),
    );
    expect(harness.computer.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          maintenanceId: "update-1",
          controlHolder: "none",
          OR: [{ controlLeaseId: "lease-1" }, { controlLeaseId: null }],
        }),
        data: expect.objectContaining({ controlLeaseId: null, controlBotId: null }),
      }),
    );
    expect(harness.setScreenControl).toHaveBeenCalledWith(
      expect.objectContaining({ providerRef: "provider-1" }),
      false,
      expect.anything(),
      "lease-1",
    );
    // The teaching recording made under the handed-back lease is saved as a draft.
    expect(harness.events.draftRecordingsOfLease).toHaveBeenCalledWith({
      spaceId: expect.any(String),
      leaseId: "lease-1",
    });
    expect(harness.jobs.enqueue).toHaveBeenCalledOnce();
  });

  it("drops the maintenance claim when provider revocation fails", async () => {
    const harness = takeoverQueue();
    harness.setScreenControl.mockRejectedValue(new Error("provider unavailable"));

    await expect(queueComputerUpdate(harness.deps, "computer-1", "bot-1")).rejects.toThrow(
      "Computer is busy",
    );

    expect(harness.jobs.enqueue).not.toHaveBeenCalled();
    expect(harness.computer.updateMany).toHaveBeenLastCalledWith({
      where: {
        id: "computer-1",
        maintenanceId: "update-1",
        controlHolder: "none",
        controlLeaseId: "lease-1",
      },
      data: {
        maintenanceId: null,
        controlHolder: "user",
        controlBotId: "bot-1",
      },
    });
    expect(harness.computerUpdate.deleteMany).toHaveBeenCalledWith({
      where: { id: "update-1", status: { in: ["reserving", "revoking"] } },
    });
  });

  it("keeps the takeover disk reference when a pending backup's guest is gone", async () => {
    const harness = takeoverQueue({ homeBackupPendingAt: new Date() });
    harness.setScreenControl.mockRejectedValue(
      Object.assign(new Error("No such container"), { name: "SandboxNotFoundError" }),
    );
    await queueComputerUpdate(harness.deps, "computer-1", "bot-1");
    expect(harness.computer.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ providerRef: null }) }),
    );
    expect(harness.jobs.enqueue).toHaveBeenCalledOnce();
  });

  it("queues the handback when the takeover's sandbox is already gone", async () => {
    const harness = takeoverQueue();
    harness.setScreenControl.mockRejectedValue(
      Object.assign(new Error("No such container"), { name: "SandboxNotFoundError" }),
    );

    await queueComputerUpdate(harness.deps, "computer-1", "bot-1");

    // A dead sandbox holds no control to release: the stranded ref is dropped and
    // the update proceeds instead of reporting busy forever.
    expect(harness.computer.updateMany).toHaveBeenCalledWith({
      where: {
        id: "computer-1",
        providerRef: "provider-1",
        state: { notIn: ["booting", "suspending"] },
        controlLeaseId: expect.any(String),
      },
      data: {
        state: "stopped",
        awakeUntil: null,
        lastForegroundAt: null,
        runningSince: null,
        providerRef: null,
      },
    });
    expect(harness.jobs.enqueue).toHaveBeenCalledOnce();
  });

  it("aborts when the idle-takeover CAS loses to a waiting run", async () => {
    const harness = takeoverQueue();
    harness.computer.updateMany.mockResolvedValueOnce({ count: 0 });

    await expect(queueComputerUpdate(harness.deps, "computer-1", "bot-1")).rejects.toThrow(
      "Computer is busy",
    );

    expect(harness.setScreenControl).not.toHaveBeenCalled();
    expect(harness.jobs.enqueue).not.toHaveBeenCalled();
    expect(harness.computerUpdate.create).not.toHaveBeenCalled();
  });

  it("queues the handback when the takeover has no provider ref", async () => {
    const harness = takeoverQueue({ providerRef: null });
    harness.setScreenControl.mockRejectedValue(new Error("provider unavailable"));

    await queueComputerUpdate(harness.deps, "computer-1", "bot-1");

    expect(harness.setScreenControl).not.toHaveBeenCalled();
    expect(harness.jobs.cancel).toHaveBeenCalledOnce();
    expect(harness.jobs.enqueue).toHaveBeenCalledOnce();
    expect(harness.computerUpdate.deleteMany).not.toHaveBeenCalled();
  });

  it("does not roll back when screen release is not implemented", async () => {
    const harness = takeoverQueue();
    (harness.deps as { sandbox: { setScreenControl?: unknown } }).sandbox = {};

    await queueComputerUpdate(harness.deps, "computer-1", "bot-1");

    expect(harness.setScreenControl).not.toHaveBeenCalled();
    expect(harness.jobs.enqueue).toHaveBeenCalledOnce();
    expect(harness.computerUpdate.deleteMany).not.toHaveBeenCalled();
  });

  it("restores the takeover when lease clear loses the reservation before revocation", async () => {
    const harness = takeoverQueue({ providerRef: null });
    harness.computer.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    await expect(queueComputerUpdate(harness.deps, "computer-1", "bot-1")).rejects.toThrow(
      "Computer is busy",
    );

    expect(harness.setScreenControl).not.toHaveBeenCalled();
    expect(harness.jobs.enqueue).not.toHaveBeenCalled();
    expect(harness.computer.updateMany).toHaveBeenLastCalledWith({
      where: {
        id: "computer-1",
        maintenanceId: "update-1",
        controlHolder: "none",
        controlLeaseId: "lease-1",
      },
      data: {
        maintenanceId: null,
        controlHolder: "user",
        controlBotId: "bot-1",
      },
    });
    expect(harness.computerUpdate.deleteMany).toHaveBeenCalledWith({
      where: { id: "update-1", status: { in: ["reserving", "revoking"] } },
    });
  });

  it("clears the lease when lease clear loses the reservation after revocation", async () => {
    const harness = takeoverQueue();
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    harness.computer.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    await expect(queueComputerUpdate(harness.deps, "computer-1", "bot-1")).rejects.toThrow(
      "Computer is busy",
    );

    expect(sink.events).toContainEqual(
      expect.objectContaining({
        message: "computer.maintenance_refused",
        reason: "control_lease_clear_refused",
        updateId: "update-1",
      }),
    );
    expect(harness.setScreenControl).toHaveBeenCalledOnce();
    expect(harness.jobs.enqueue).not.toHaveBeenCalled();
    expect(harness.computer.updateMany).toHaveBeenLastCalledWith({
      where: {
        id: "computer-1",
        maintenanceId: "update-1",
        controlHolder: "none",
        controlBotId: "bot-1",
      },
      data: {
        maintenanceId: null,
        controlHolder: "none",
        controlLeaseId: null,
        controlUserId: null,
        controlLeaseExpiresAt: null,
        controlBotId: null,
      },
    });
    expect(harness.computer.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ controlHolder: "user" }),
      }),
    );
    expect(harness.computerUpdate.deleteMany).toHaveBeenCalledWith({
      where: { id: "update-1", status: { in: ["reserving", "revoking", "revoked"] } },
    });
  });

  it("keeps the parked lease until Recover destroys the guest", async () => {
    const harness = takeoverQueue({
      controlHolder: "none",
      controlBotId: null,
      state: "suspended",
      controlLeaseExpiresAt: new Date(0),
    });
    await queueComputerUpdate(harness.deps, "computer-1", "bot-1", "recover");
    expect(harness.computer.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ controlLeaseId: "lease-1" }) }),
    );
    expect(harness.setScreenControl).not.toHaveBeenCalled();
  });

  it("refuses maintenance while a failed revoke still holds a lease", async () => {
    const harness = takeoverQueue({
      controlHolder: "none",
      controlBotId: null,
    });

    await expect(queueComputerUpdate(harness.deps, "computer-1", "bot-1")).rejects.toThrow(
      "Computer is busy",
    );

    expect(harness.computer.updateMany).not.toHaveBeenCalled();
    expect(harness.setScreenControl).not.toHaveBeenCalled();
    expect(harness.jobs.enqueue).not.toHaveBeenCalled();
  });

  it("gives an idle takeover back when a reserving update goes stale before handback", async () => {
    const { row, deps, computer } = fixture("reserving");

    await reconcileComputerUpdates(deps);

    expect(row.status).toBe("failed");
    expect(computer.updateMany).toHaveBeenCalledWith({
      where: {
        id: row.computerId,
        maintenanceId: row.id,
        controlHolder: "none",
        controlBotId: row.botId,
        controlLeaseId: { not: null },
      },
      data: { maintenanceId: null, controlHolder: "user" },
    });
    expect(computer.updateMany).toHaveBeenCalledOnce();
  });

  it("gives an idle takeover back when revoking goes stale before the provider release", async () => {
    const { row, deps, computer } = fixture("revoking");

    await reconcileComputerUpdates(deps);

    expect(row.status).toBe("failed");
    expect(computer.updateMany).toHaveBeenCalledWith({
      where: {
        id: row.computerId,
        maintenanceId: row.id,
        controlHolder: "none",
        controlBotId: row.botId,
        controlLeaseId: { not: null },
      },
      data: { maintenanceId: null, controlHolder: "user" },
    });
    expect(computer.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ controlLeaseId: null }),
      }),
    );
  });

  it("gives an idle takeover back while provider release is still pending", async () => {
    const harness = takeoverQueue();
    const pending = deferred();
    harness.setScreenControl.mockImplementation(() => pending.promise);
    const work = queueComputerUpdate(harness.deps, "computer-1", "bot-1");
    await vi.waitFor(() => expect(harness.setScreenControl).toHaveBeenCalledOnce());

    await reconcileComputerUpdates(harness.deps);

    expect(harness.computer.updateMany).toHaveBeenCalledWith({
      where: {
        id: "computer-1",
        maintenanceId: "update-1",
        controlHolder: "none",
        controlBotId: "bot-1",
        controlLeaseId: { not: null },
      },
      data: { maintenanceId: null, controlHolder: "user" },
    });
    expect(harness.computer.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ controlLeaseId: null }),
      }),
    );

    pending.resolve();
    await expect(work).rejects.toThrow("Computer is busy");
    expect(harness.jobs.enqueue).not.toHaveBeenCalled();
    expect(harness.computer.updateMany).toHaveBeenCalledWith({
      where: {
        id: "computer-1",
        controlLeaseId: "lease-1",
        controlBotId: "bot-1",
        OR: [{ maintenanceId: "update-1" }, { maintenanceId: null, controlHolder: "user" }],
      },
      data: {
        maintenanceId: null,
        controlHolder: "none",
        controlLeaseId: null,
        controlUserId: null,
        controlLeaseExpiresAt: null,
        controlBotId: null,
      },
    });
    expect(harness.jobs.cancel).toHaveBeenCalledOnce();
    expect(harness.run.updateMany).not.toHaveBeenCalled();
  });

  it("clears a lease the provider released after reconciliation gave it back", async () => {
    const harness = takeoverQueue();
    const pending = deferred();
    harness.setScreenControl.mockImplementation(() => pending.promise);
    const work = queueComputerUpdate(harness.deps, "computer-1", "bot-1");
    await vi.waitFor(() => expect(harness.setScreenControl).toHaveBeenCalledOnce());
    await reconcileComputerUpdates(harness.deps);

    pending.resolve();
    await expect(work).rejects.toThrow("Computer is busy");

    const clearOrder = harness.computer.updateMany.mock.invocationCallOrder.at(-1) ?? 0;
    expect(harness.computer.updateMany).toHaveBeenLastCalledWith({
      where: {
        id: "computer-1",
        controlLeaseId: "lease-1",
        controlBotId: "bot-1",
        OR: [{ maintenanceId: "update-1" }, { maintenanceId: null, controlHolder: "user" }],
      },
      data: {
        maintenanceId: null,
        controlHolder: "none",
        controlLeaseId: null,
        controlUserId: null,
        controlLeaseExpiresAt: null,
        controlBotId: null,
      },
    });
    expect(harness.run.updateMany).not.toHaveBeenCalled();
    expect(harness.jobs.cancel).toHaveBeenCalledOnce();
    expect(harness.jobs.cancel.mock.invocationCallOrder[0] ?? 0).toBeGreaterThan(clearOrder);
    expect(harness.jobs.enqueue).not.toHaveBeenCalled();
  });

  it("keeps takeover expiry when a late release cannot clear the lease", async () => {
    const harness = takeoverQueue();
    const pending = deferred();
    harness.setScreenControl.mockImplementation(() => pending.promise);
    const work = queueComputerUpdate(harness.deps, "computer-1", "bot-1");
    await vi.waitFor(() => expect(harness.setScreenControl).toHaveBeenCalledOnce());
    await reconcileComputerUpdates(harness.deps);
    harness.computerRow.controlLeaseId = "lease-replaced";

    pending.resolve();
    await expect(work).rejects.toThrow("Computer is busy");

    expect(harness.jobs.cancel).not.toHaveBeenCalled();
    expect(harness.run.updateMany).not.toHaveBeenCalled();
    expect(harness.jobs.enqueue).not.toHaveBeenCalled();
  });

  it("clears a revoked lease when handback stalls after the provider release", async () => {
    const { row, deps, computer, computerUpdate } = fixture("revoked");

    await reconcileComputerUpdates(deps);

    expect(row.status).toBe("failed");
    expect(computerUpdate.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: expect.arrayContaining([expect.objectContaining({ status: "revoked" })]),
        },
      }),
    );
    expect(computer.updateMany).toHaveBeenCalledWith({
      where: {
        id: row.computerId,
        maintenanceId: row.id,
        controlHolder: "none",
        controlBotId: row.botId,
      },
      data: {
        maintenanceId: null,
        controlHolder: "none",
        controlLeaseId: null,
        controlUserId: null,
        controlLeaseExpiresAt: null,
        controlBotId: null,
      },
    });
    expect(computer.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ controlHolder: "user" }),
      }),
    );
  });

  it.each([
    ["reserving", "revoking_claim_lost"],
    ["revoking", "release_confirmation_lost"],
    ["revoked", "queue_claim_lost"],
  ])("records the refusal when the %s handback marker is lost", async (status, reason) => {
    const harness = takeoverQueue();
    const change = harness.computerUpdate.updateMany.getMockImplementation()!;
    harness.computerUpdate.updateMany.mockImplementation(async (args) =>
      args.where.status === status ? { count: 0 } : change(args),
    );
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    await expect(
      queueComputerUpdate(harness.deps, "computer-1", "bot-1", "recover"),
    ).rejects.toThrow("Computer is busy");
    expect(harness.jobs.enqueue).not.toHaveBeenCalled();
    expect(sink.events.filter((event) => event.message === "computer.maintenance_refused")).toEqual(
      [
        expect.objectContaining({
          "computer.id": "computer-1",
          "bot.id": "bot-1",
          action: "recover",
          updateId: "update-1",
          reason,
        }),
      ],
    );
  });

  it("records revocation before the provider release and confirms it after", async () => {
    const harness = takeoverQueue();
    harness.setScreenControl.mockImplementation(async () => {
      expect(harness.computerUpdate.updateMany).toHaveBeenCalledWith({
        where: { id: "update-1", status: "reserving" },
        data: { status: "revoking" },
      });
      expect(harness.computerUpdate.updateMany).not.toHaveBeenCalledWith({
        where: { id: "update-1", status: "revoking" },
        data: { status: "revoked" },
      });
    });

    await queueComputerUpdate(harness.deps, "computer-1", "bot-1");

    const statusOrder = (status: string) => {
      const index = harness.computerUpdate.updateMany.mock.calls.findIndex(
        (call) => call[0].data?.status === status,
      );
      return harness.computerUpdate.updateMany.mock.invocationCallOrder[index];
    };
    const clearIndex = harness.computer.updateMany.mock.calls.findIndex(
      (call) => call[0]?.data?.controlLeaseId === null,
    );
    const provider = harness.setScreenControl.mock.invocationCallOrder[0];
    const clear = harness.computer.updateMany.mock.invocationCallOrder[clearIndex];
    expect(statusOrder("revoking")).toBeLessThan(provider ?? 0);
    expect(provider).toBeLessThan(statusOrder("revoked") ?? 0);
    expect(statusOrder("revoked")).toBeLessThan(clear ?? 0);
    expect(clear).toBeLessThan(statusOrder("queued") ?? 0);
  });

  it("clears a stale reservation once the lease was already released", async () => {
    const { row, deps, computer } = fixture("reserving");
    computer.updateMany.mockResolvedValueOnce({ count: 0 });

    await reconcileComputerUpdates(deps);

    expect(row.status).toBe("failed");
    expect(computer.updateMany).toHaveBeenLastCalledWith({
      where: { id: row.computerId, maintenanceId: row.id },
      data: { maintenanceId: null },
    });
  });
});

function takeoverQueue(
  overrides: {
    state?: string;
    controlLeaseExpiresAt?: Date;
    controlHolder?: string;
    controlBotId?: string | null;
    homeBackupPendingAt?: Date;
    providerRef?: string | null;
  } = {},
) {
  const computerRow = {
    id: "computer-1",
    kind: "fake",
    scope: "team",
    spaceId: "space",
    userId: "user",
    homeKey: "bot-1",
    providerRef: "provider-1" as string | null,
    state: "running",
    maintenanceId: null,
    controlHolder: "user",
    controlBotId: "bot-1" as string | null,
    controlLeaseId: "lease-1" as string | null,
    controlLeaseExpiresAt: new Date("2026-01-01T00:00:00.000Z"),
    ...overrides,
  };
  const updateRow = {
    id: "update-1",
    computerId: computerRow.id,
    botId: "bot-1",
    action: "update",
    status: "queued",
    stage: "preparing",
    computer: { ...computerRow, bots: [{ id: "bot-1", name: "Writer" }] },
  };
  const computer = {
    findFirst: vi.fn(async () => null),
    updateMany: vi.fn(
      async (args?: {
        where?: { controlLeaseId?: unknown };
        data?: { controlLeaseId?: string | null };
      }) => {
        const leaseId = args?.where?.controlLeaseId;
        if (typeof leaseId === "string" && leaseId !== computerRow.controlLeaseId) {
          return { count: 0 };
        }
        return { count: 1 };
      },
    ),
    findUnique: vi.fn(async () => computerRow),
    findUniqueOrThrow: vi.fn(async () => computerRow),
  };
  const run = {
    updateMany: vi.fn(async () => ({ count: 1 })),
  };
  const computerUpdate = {
    create: vi.fn(async ({ data }: { data?: { status?: string } }) => {
      if (data?.status) updateRow.status = data.status;
      return updateRow;
    }),
    findUniqueOrThrow: vi.fn(async () => updateRow),
    updateMany: vi.fn(
      async ({ where, data }: { where: { status?: string }; data?: { status?: string } }) => {
        if (where.status && where.status !== updateRow.status) return { count: 0 };
        if (data) Object.assign(updateRow, data);
        return { count: 1 };
      },
    ),
    findMany: vi.fn(async (args?: { where?: { OR?: { status?: string }[] } }) => {
      const statuses = args?.where?.OR?.flatMap((item) => (item.status ? [item.status] : []));
      if (statuses && statuses.length > 0 && !statuses.includes(updateRow.status)) return [];
      return [updateRow];
    }),
    deleteMany: vi.fn(async () => ({ count: 1 })),
  };
  const prisma = {
    $queryRaw: vi.fn(async () => []),
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
    computer,
    computerUpdate,
    run,
    bot: { findFirst: vi.fn(async () => ({ thread: { id: "thread-1" } })) },
  };
  const jobs = { enqueue: vi.fn(async () => {}), cancel: vi.fn(async () => {}) };
  const setScreenControl = vi.fn(async () => {});
  const events = {
    append: vi.fn(async () => ({ threadId: "thread-1", seq: 1 })),
    draftRecordingsOfLease: vi.fn(async (): Promise<string[]> => []),
    publishSpaceChange: vi.fn(async () => {}),
  };
  const deps = { prisma, jobs, sandbox: { setScreenControl }, events } as unknown as Parameters<
    typeof queueComputerUpdate
  >[0] &
    Parameters<typeof reconcileComputerUpdates>[0];
  return { computer, computerRow, computerUpdate, deps, events, jobs, run, setScreenControl };
}
