import type {
  AdapterContext,
  BackgroundJob,
  JobPublisher,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import { SandboxDamagedError } from "@rakazo/adapter-kit";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import {
  clearInactiveUserComputerControl,
  expireComputerControl,
  hasActiveComputerControl,
  revokeOnResume,
  revokeScreenControl,
} from "./computer-control.js";

describe("computer control leases", () => {
  it("requires every persisted lease boundary to authorize control", () => {
    const now = new Date("2026-01-01T00:00:00.000Z");
    const active = {
      controlHolder: "user",
      controlLeaseId: "lease-1",
      controlLeaseExpiresAt: new Date(now.getTime() + 1),
    };
    expect(hasActiveComputerControl(active, now)).toBe(true);
    expect(hasActiveComputerControl({ ...active, controlHolder: "none" }, now)).toBe(false);
    expect(hasActiveComputerControl({ ...active, controlLeaseId: null }, now)).toBe(false);
    expect(hasActiveComputerControl({ ...active, controlLeaseExpiresAt: now }, now)).toBe(false);
  });

  it("only claims an abandoned suspending row whose control was parked", () => {
    const parked = {
      state: "suspending",
      controlHolder: "none",
      controlLeaseExpiresAt: new Date(0),
      updatedAt: new Date("2024-01-01T00:00:00.000Z"),
    };
    expect(revokeOnResume(parked)).toBe(true);
    expect(revokeOnResume({ ...parked, updatedAt: new Date() })).toBe(false);
    expect(revokeOnResume({ ...parked, updatedAt: null })).toBe(false);
    expect(revokeOnResume({ ...parked, updatedAt: undefined })).toBe(false);
    expect(revokeOnResume({ ...parked, controlHolder: "user" })).toBe(false);
    expect(
      revokeOnResume({ ...parked, controlLeaseExpiresAt: new Date(Date.now() + 60_000) }),
    ).toBe(false);
  });

  it("takes over a parked error lease left by a failed destroy, but not live or unparked control", () => {
    const failedDestroy = {
      state: "error",
      controlHolder: "none",
      controlLeaseExpiresAt: new Date(0),
      updatedAt: new Date(),
    };
    expect(revokeOnResume(failedDestroy)).toBe(true);
    expect(
      revokeOnResume({ ...failedDestroy, updatedAt: new Date("2024-01-01T00:00:00.000Z") }),
    ).toBe(true);
    expect(
      revokeOnResume({ ...failedDestroy, controlLeaseExpiresAt: new Date(Date.now() + 60_000) }),
    ).toBe(false);
    expect(revokeOnResume({ ...failedDestroy, controlLeaseExpiresAt: null })).toBe(false);
    expect(revokeOnResume({ ...failedDestroy, controlHolder: "user" })).toBe(false);
  });

  it("leaves the spent lease to the Start that owns the boot stamp", async () => {
    const harness = controlHarness({ controlLeaseExpiresAt: new Date(0) });
    harness.computer.state = "booting";
    expect(await expireComputerControl(harness.deps, "computer-id", "lease-1")).toBe(false);
    expect(harness.prisma.computer.updateMany).not.toHaveBeenCalled();
    expect(harness.setScreenControl).not.toHaveBeenCalled();
  });

  it("defers expiry during a live boot so the boot stamp is not invalidated", async () => {
    const now = new Date("2026-01-01T00:01:00.000Z");
    const harness = controlHarness({
      controlLeaseExpiresAt: new Date(now.getTime() - 1_000),
      updatedAt: new Date(now.getTime() - 5_000),
    });
    harness.computer.state = "booting";

    expect(await expireComputerControl(harness.deps, "computer-id", "lease-1", now)).toBe(false);
    expect(harness.prisma.computer.updateMany).not.toHaveBeenCalled();
    expect(harness.setScreenControl).not.toHaveBeenCalled();
    expect(harness.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "computer.control-expire",
        payload: { computerId: "computer-id", leaseId: "lease-1" },
        replaceKey: "computer.control-expire:computer-id:lease-1",
      }),
    );
  });

  it("preserves the abandoned boot stamp when expiring a lapsed lease on an abandoned boot", async () => {
    const now = new Date("2026-01-01T00:10:00.000Z");
    const abandonedAt = new Date("2026-01-01T00:00:00.000Z");
    const harness = controlHarness({
      controlLeaseExpiresAt: new Date(now.getTime() - 1_000),
      updatedAt: abandonedAt,
    });
    harness.computer.state = "booting";

    expect(await expireComputerControl(harness.deps, "computer-id", "lease-1", now)).toBe(true);
    expect(harness.prisma.computer.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "computer-id",
          state: "booting",
          updatedAt: abandonedAt,
        }),
        data: { controlLeaseExpiresAt: new Date(0), updatedAt: abandonedAt },
      }),
    );
  });

  it("leaves a parked lease to repair without suppressing ordinary expiry during suspension", async () => {
    const harness = controlHarness({ controlLeaseExpiresAt: new Date(0) });
    harness.computer.state = "suspending";
    harness.computer.controlHolder = "none";
    expect(await expireComputerControl(harness.deps, "computer-id", "lease-1")).toBe(false);
    expect(harness.prisma.computer.updateMany).not.toHaveBeenCalled();
    expect(harness.setScreenControl).not.toHaveBeenCalled();
    harness.computer.controlHolder = "user";
    await expireComputerControl(harness.deps, "computer-id", "lease-1");
    expect(harness.setScreenControl).toHaveBeenCalledOnce();
  });

  it("leaves an abandoned parked suspending lease for reclaim without moving its stamp", async () => {
    const harness = controlHarness({ controlLeaseExpiresAt: new Date(0) });
    Object.assign(harness.computer, {
      state: "suspending",
      controlHolder: "none",
      updatedAt: new Date("2024-01-01T00:00:00.000Z"),
    });
    expect(await expireComputerControl(harness.deps, "computer-id", "lease-1")).toBe(false);
    expect(harness.prisma.computer.updateMany).not.toHaveBeenCalled();
    expect(harness.setScreenControl).not.toHaveBeenCalled();
  });

  it("reschedules an early delivery without revoking control", async () => {
    const expiresAt = new Date("2026-01-01T00:00:01.000Z");
    const harness = controlHarness({ controlLeaseExpiresAt: expiresAt });

    await expect(
      expireComputerControl(
        harness.deps,
        "computer-id",
        "lease-1",
        new Date("2026-01-01T00:00:00.000Z"),
      ),
    ).resolves.toBe(false);

    expect(harness.enqueue).toHaveBeenCalledWith({
      name: "computer.control-expire",
      payload: { computerId: "computer-id", leaseId: "lease-1" },
      availableAt: expiresAt,
      replaceKey: "computer.control-expire:computer-id:lease-1",
    });
    expect(harness.setScreenControl).not.toHaveBeenCalled();
  });

  it("denies control, revokes the stream, and clears the lease without resuming a run", async () => {
    const harness = controlHarness();

    await expect(expireComputerControl(harness.deps, "computer-id", "lease-1")).resolves.toBe(true);

    expect(harness.prisma.computer.updateMany.mock.calls[0]?.[0]).toMatchObject({
      where: { id: "computer-id", controlLeaseId: "lease-1" },
      data: { controlLeaseExpiresAt: new Date(0) },
    });
    expect(harness.setScreenControl).toHaveBeenCalledWith(
      expect.objectContaining({ providerRef: "computer" }),
      false,
      expect.objectContaining({ operationId: "computer.control-expire" }),
      "lease-1",
    );
    expect(harness.events.releaseUserControl).toHaveBeenCalledWith({
      spaceId: "workspace",
      computerId: "computer-id",
      botId: "bot",
      leaseId: "lease-1",
      reason: "expired",
    });
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it("keeps a lease a heartbeat renewed after the expiry job read it", async () => {
    const lapsed = new Date("2026-01-01T00:00:00.000Z");
    const renewed = new Date("2026-01-01T00:01:30.000Z");
    const harness = controlHarness({ controlLeaseExpiresAt: lapsed });
    harness.prisma.computer.findUnique
      .mockResolvedValueOnce(harness.computer)
      .mockResolvedValueOnce({ ...harness.computer, controlLeaseExpiresAt: renewed });
    harness.prisma.computer.updateMany.mockResolvedValueOnce({ count: 0 });

    await expect(
      expireComputerControl(harness.deps, "computer-id", "lease-1", lapsed),
    ).resolves.toBe(false);

    // The claim itself requires the lease still to be lapsed, so a renewal in between wins.
    expect(harness.prisma.computer.updateMany.mock.calls[0]?.[0]).toMatchObject({
      where: {
        controlLeaseId: "lease-1",
        OR: [{ controlLeaseExpiresAt: null }, { controlLeaseExpiresAt: { lte: lapsed } }],
      },
    });
    expect(harness.setScreenControl).not.toHaveBeenCalled();
    expect(harness.events.releaseUserControl).not.toHaveBeenCalled();
    expect(harness.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: "computer.control-expire", availableAt: renewed }),
    );
  });

  it("keeps the denied lease retryable when provider revocation fails", async () => {
    const harness = controlHarness({
      revokeError: new Error("provider unavailable"),
    });

    await expect(expireComputerControl(harness.deps, "computer-id", "lease-1")).rejects.toThrow(
      "provider unavailable",
    );

    expect(harness.prisma.computer.updateMany).toHaveBeenCalledTimes(1);
    expect(harness.prisma.computer.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "computer-id", controlLeaseId: "lease-1" }),
      data: { controlLeaseExpiresAt: new Date(0) },
    });
    expect(harness.events.releaseUserControl).not.toHaveBeenCalled();
  });

  it("releases the lease and drops the dead ref when the sandbox is already gone", async () => {
    const harness = controlHarness({
      revokeError: Object.assign(new Error("No such container"), {
        name: "SandboxNotFoundError",
      }),
    });

    await expect(expireComputerControl(harness.deps, "computer-id", "lease-1")).resolves.toBe(true);

    expect(harness.prisma.computer.updateMany).toHaveBeenCalledWith({
      where: {
        id: "computer-id",
        providerRef: "computer",
        state: { notIn: ["booting", "suspending"] },
        controlLeaseId: "lease-1",
      },
      data: {
        state: "stopped",
        awakeUntil: null,
        lastForegroundAt: null,
        runningSince: null,
        providerRef: null,
      },
    });
    expect(harness.events.releaseUserControl).toHaveBeenCalledWith(
      expect.objectContaining({ leaseId: "lease-1", reason: "expired" }),
    );
  });

  it("clears an orphaned lease instead of rescheduling when the sandbox is gone", async () => {
    const harness = controlHarness({
      controlBotId: null,
      revokeError: Object.assign(new Error("No such container"), {
        name: "SandboxNotFoundError",
      }),
    });

    await expect(expireComputerControl(harness.deps, "computer-id", "lease-1")).resolves.toBe(true);

    expect(harness.events.releaseUserControl).toHaveBeenCalledWith(
      expect.objectContaining({ botId: null, leaseId: "lease-1", reason: "expired" }),
    );
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it("retries atomic lease cleanup when release-event persistence fails", async () => {
    const harness = controlHarness({ finalizeError: new Error("event unavailable") });

    await expect(expireComputerControl(harness.deps, "computer-id", "lease-1")).rejects.toThrow(
      "event unavailable",
    );
    await expect(expireComputerControl(harness.deps, "computer-id", "lease-1")).resolves.toBe(true);

    expect(harness.events.releaseUserControl).toHaveBeenCalledTimes(2);
  });

  it("does not revoke a replacement lease", async () => {
    const harness = controlHarness({ controlLeaseId: "lease-2" });
    await expect(expireComputerControl(harness.deps, "computer-id", "lease-1")).resolves.toBe(
      false,
    );
    expect(harness.setScreenControl).not.toHaveBeenCalled();
    expect(harness.prisma.computer.updateMany).not.toHaveBeenCalled();
  });

  it("revokes screen control, counting a gone sandbox as released", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const setScreenControl = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error("No such container"), { name: "SandboxNotFoundError" }),
      );
    const sandbox = { setScreenControl } as unknown as SandboxProvider;
    const computer = {
      id: "computer-1",
      homeKey: "bot-1",
      kind: "docker",
      providerRef: "provider-1",
    };
    const prisma = {
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
      $queryRaw: vi.fn(async () => []),
      computer: { updateMany, findUnique: vi.fn().mockResolvedValue(computer) },
    } as unknown as PrismaClient;
    const context = {
      operationId: "op",
      traceId: "op",
      spaceId: "workspace",
      userId: "user",
      signal: new AbortController().signal,
    };

    await revokeScreenControl({ prisma, sandbox }, computer, context, "lease-1");

    expect(setScreenControl).toHaveBeenCalledWith(
      expect.objectContaining({ providerRef: "provider-1" }),
      false,
      context,
      "lease-1",
    );
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: "computer-1",
        providerRef: "provider-1",
        state: { notIn: ["booting", "suspending"] },
        controlLeaseId: "lease-1",
      },
      data: {
        state: "stopped",
        awakeUntil: null,
        lastForegroundAt: null,
        runningSince: null,
        providerRef: null,
      },
    });
  });

  it("rethrows a live-sandbox revoke failure and leaves the ref alone", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const prisma = { computer: { updateMany } } as unknown as PrismaClient;
    const setScreenControl = vi.fn().mockRejectedValue(new Error("provider unavailable"));
    const sandbox = { setScreenControl } as unknown as SandboxProvider;
    const computer = {
      id: "computer-1",
      homeKey: "bot-1",
      kind: "docker",
      providerRef: "provider-1",
    };

    await expect(
      revokeScreenControl({ prisma, sandbox }, computer, contextStub(), "lease-1"),
    ).rejects.toThrow("provider unavailable");
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("keeps the dead ref for a mid-replacement revoke on a gone sandbox", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const prisma = { computer: { updateMany } } as unknown as PrismaClient;
    const setScreenControl = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error("No such container"), { name: "SandboxNotFoundError" }),
      );
    const sandbox = { setScreenControl } as unknown as SandboxProvider;
    const computer = {
      id: "computer-1",
      homeKey: "bot-1",
      kind: "docker",
      providerRef: "provider-1",
    };

    await revokeScreenControl({ prisma, sandbox }, computer, contextStub(), "lease-1", {
      clearGoneRef: false,
    });

    expect(updateMany).not.toHaveBeenCalled();
  });

  it("stops a damaged sandbox, keeps its disk ref, and releases the control lease", async () => {
    const harness = controlHarness({
      revokeError: new SandboxDamagedError({
        cause: new Error("Read-only file system"),
      }),
    });

    await expect(expireComputerControl(harness.deps, "computer-id", "lease-1")).resolves.toBe(true);

    // Claims suspending and parks the lease before calling stop so concurrent expiries
    // return early without advancing updatedAt and cannot stop a resumed sandbox.
    expect(harness.prisma.computer.updateMany).toHaveBeenNthCalledWith(2, {
      where: {
        id: "computer-id",
        providerRef: "computer",
        state: "running",
        controlLeaseId: "lease-1",
      },
      data: {
        state: "suspending",
        updatedAt: expect.any(Date),
        controlHolder: "none",
        controlLeaseExpiresAt: new Date(0),
      },
    });
    expect(harness.stop).toHaveBeenCalledWith(
      expect.objectContaining({ providerRef: "computer" }),
      expect.objectContaining({ operationId: "computer.control-expire" }),
      { discardUnsaved: true },
    );
    expect(harness.prisma.computer.updateMany).toHaveBeenNthCalledWith(3, {
      where: {
        id: "computer-id",
        providerRef: "computer",
        state: "suspending",
        updatedAt: expect.any(Date),
      },
      data: {
        state: "stopped",
        awakeUntil: null,
        lastForegroundAt: null,
        runningSince: null,
        controlHolder: "user",
      },
    });
    expect(harness.events.releaseUserControl).toHaveBeenCalledWith(
      expect.objectContaining({ leaseId: "lease-1", reason: "expired" }),
    );
  });

  it("does not stop a sandbox that was already restarted under a newer lease", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const computer = {
      id: "computer-1",
      homeKey: "bot-1",
      kind: "boat",
      providerRef: "provider-1",
      state: "running",
      controlLeaseId: null,
    };
    const prisma = {
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
      $queryRaw: vi.fn(async () => []),
      computer: { updateMany, findUnique: vi.fn().mockResolvedValue(computer) },
    } as unknown as PrismaClient;
    const setScreenControl = vi.fn().mockRejectedValue(new SandboxDamagedError());
    const stop = vi.fn().mockResolvedValue(undefined);
    const sandbox = { setScreenControl, stop } as unknown as SandboxProvider;

    await revokeScreenControl({ prisma, sandbox }, computer, contextStub(), "lease-1");

    expect(stop).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("rethrows without calling stop when another lifecycle transition owns the row", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const computer = {
      id: "computer-1",
      homeKey: "bot-1",
      kind: "boat",
      providerRef: "provider-1",
      state: "suspending",
      controlLeaseId: "lease-1",
    };
    const prisma = {
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
      $queryRaw: vi.fn(async () => []),
      computer: { updateMany, findUnique: vi.fn().mockResolvedValue(computer) },
    } as unknown as PrismaClient;
    const setScreenControl = vi.fn().mockRejectedValue(new SandboxDamagedError());
    const stop = vi.fn().mockResolvedValue(undefined);
    const sandbox = { setScreenControl, stop } as unknown as SandboxProvider;

    await expect(
      revokeScreenControl({ prisma, sandbox }, computer, contextStub(), "lease-1"),
    ).rejects.toBeInstanceOf(SandboxDamagedError);

    expect(stop).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("rolls back the suspending claim if stopping a damaged sandbox fails transiently", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const computer = {
      id: "computer-1",
      homeKey: "bot-1",
      kind: "boat",
      providerRef: "provider-1",
      state: "running",
      controlHolder: "user",
      controlLeaseId: "lease-1",
      controlLeaseExpiresAt: new Date(0),
    };
    const prisma = {
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
      $queryRaw: vi.fn(async () => []),
      computer: { updateMany, findUnique: vi.fn().mockResolvedValue(computer) },
    } as unknown as PrismaClient;
    const setScreenControl = vi.fn().mockRejectedValue(new SandboxDamagedError());
    const stop = vi.fn().mockRejectedValue(new Error("provider timeout"));
    const sandbox = { setScreenControl, stop } as unknown as SandboxProvider;

    await expect(
      revokeScreenControl({ prisma, sandbox }, computer, contextStub(), "lease-1"),
    ).rejects.toThrow("provider timeout");

    expect(updateMany).toHaveBeenNthCalledWith(1, {
      where: {
        id: "computer-1",
        providerRef: "provider-1",
        state: "running",
        controlLeaseId: "lease-1",
      },
      data: {
        state: "suspending",
        updatedAt: expect.any(Date),
        controlHolder: "none",
        controlLeaseExpiresAt: new Date(0),
      },
    });
    expect(updateMany).toHaveBeenNthCalledWith(2, {
      where: {
        id: "computer-1",
        state: "suspending",
        updatedAt: expect.any(Date),
      },
      data: {
        state: "running",
        controlHolder: "user",
        controlLeaseExpiresAt: new Date(0),
      },
    });
  });

  it("stops a damaged sandbox without clearing the row during mid-replacement revoke", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const prisma = { computer: { updateMany } } as unknown as PrismaClient;
    const setScreenControl = vi.fn().mockRejectedValue(new SandboxDamagedError());
    const stop = vi.fn().mockResolvedValue(undefined);
    const sandbox = { setScreenControl, stop } as unknown as SandboxProvider;
    const computer = {
      id: "computer-1",
      homeKey: "bot-1",
      kind: "boat",
      providerRef: "provider-1",
    };

    await revokeScreenControl({ prisma, sandbox }, computer, contextStub(), "lease-1", {
      clearGoneRef: false,
    });

    expect(stop).toHaveBeenCalledWith(
      expect.objectContaining({ providerRef: "provider-1" }),
      expect.objectContaining({ operationId: "op" }),
      { discardUnsaved: true },
    );
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("skips the provider entirely when the computer has no ref", async () => {
    const prisma = { computer: { updateMany: vi.fn() } } as unknown as PrismaClient;
    const setScreenControl = vi.fn();
    const sandbox = { setScreenControl } as unknown as SandboxProvider;

    await revokeScreenControl(
      { prisma, sandbox },
      { id: "computer-1", homeKey: "bot-1", kind: "docker", providerRef: null },
      contextStub(),
      "lease-1",
    );

    expect(setScreenControl).not.toHaveBeenCalled();
  });

  it("clears user control left without a lease, and never a lease awaiting revocation", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const prisma = { computer: { updateMany } } as unknown as PrismaClient;

    await expect(clearInactiveUserComputerControl(prisma, "computer-1")).resolves.toBe(true);
    expect(updateMany.mock.calls[0]?.[0].where).toEqual({
      id: "computer-1",
      controlHolder: "user",
      controlLeaseId: null,
    });
  });

  it("revokes then clears orphaned user control when expiry has no control bot id", async () => {
    const harness = controlHarness({ controlBotId: null });
    await expect(expireComputerControl(harness.deps, "computer-id", "lease-1")).resolves.toBe(true);
    expect(harness.setScreenControl).toHaveBeenCalledWith(
      expect.objectContaining({ providerRef: "computer" }),
      false,
      expect.objectContaining({ operationId: "computer.control-expire" }),
      "lease-1",
    );
    expect(harness.events.releaseUserControl).toHaveBeenCalledWith(
      expect.objectContaining({ botId: null, leaseId: "lease-1", reason: "expired" }),
    );
  });
});

function contextStub(): AdapterContext {
  return {
    operationId: "op",
    traceId: "op",
    spaceId: "workspace",
    userId: "user",
    signal: new AbortController().signal,
  };
}

function controlHarness(
  options: {
    controlLeaseId?: string;
    controlLeaseExpiresAt?: Date | null;
    controlBotId?: string | null;
    updatedAt?: Date;
    revokeError?: Error;
    finalizeError?: Error;
    enqueueError?: Error;
  } = {},
) {
  const computer = {
    id: "computer-id",
    homeKey: "team-workspace",
    providerRef: "computer",
    kind: "docker",
    state: "running",
    updatedAt: options.updatedAt ?? new Date("2026-01-01T00:00:00.000Z"),
    controlHolder: "user",
    controlLeaseId: options.controlLeaseId ?? "lease-1",
    controlBotId: options.controlBotId === undefined ? "bot" : options.controlBotId,
    controlLeaseExpiresAt:
      options.controlLeaseExpiresAt === undefined
        ? new Date("2026-01-01T00:00:00.000Z")
        : options.controlLeaseExpiresAt,
    spaceId: "workspace",
    userId: "user",
  };
  const prisma = {
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
    $queryRaw: vi.fn(async () => []),
    computer: {
      findUnique: vi.fn().mockResolvedValue(computer),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    bot: {
      findUnique: vi.fn().mockResolvedValue({
        id: "bot",
        thread: { id: "thread" },
        computer,
      }),
    },
  };
  const setScreenControl = vi.fn(async () => {
    if (options.revokeError) throw options.revokeError;
  });
  const stop = vi.fn().mockResolvedValue(undefined);
  const sandbox = { setScreenControl, stop };
  const enqueue = vi.fn(async (_job: BackgroundJob) => undefined);
  if (options.enqueueError) enqueue.mockRejectedValueOnce(options.enqueueError);
  const jobs = { enqueue, cancel: vi.fn().mockResolvedValue(undefined), close: vi.fn() };
  const releaseUserControl = vi.fn().mockResolvedValue(true);
  if (options.finalizeError) {
    releaseUserControl.mockRejectedValueOnce(options.finalizeError);
  }
  const events = {
    append: vi.fn().mockResolvedValue({}),
    releaseUserControl,
  };
  return {
    computer,
    prisma,
    setScreenControl,
    stop,
    enqueue,
    events,
    deps: {
      prisma: prisma as unknown as PrismaClient,
      sandbox: sandbox as unknown as SandboxProvider,
      jobs: jobs as unknown as JobPublisher,
      events: events as unknown as ThreadEvents,
    },
  };
}
