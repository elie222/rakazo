import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { onError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import type { AdapterContext } from "@rakazo/adapter-kit";
import {
  EXECUTION_LEASE_MS,
  expireComputerControl,
  FakeSandboxProvider,
  InMemoryJobQueue,
  LocalAgentHomeStore,
} from "@rakazo/adapters";
import { RELEASED_CONTROL } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { afterEach, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { handleRpcError } from "../rpc-errors.js";

const context = {
  operationId: "restart",
  traceId: "test",
  spaceId: "space",
  userId: "user",
  botId: "bot",
  signal: new AbortController().signal,
} satisfies AdapterContext;

let dataDir = "";
afterEach(async () => {
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
  dataDir = "";
  vi.restoreAllMocks();
});

async function harness(
  seed: {
    state: string;
    providerRef: string | null;
    scope?: string;
    controlHolder?: string;
    controlLeaseId?: string | null;
    controlLeaseExpiresAt?: Date | null;
    controlBotId?: string | null;
    controlUserId?: string | null;
    liveExecutionLease?: boolean;
  },
  otherRun: unknown = null,
) {
  dataDir = await mkdtemp(path.join(tmpdir(), "computer-restart-"));
  const sandbox = new FakeSandboxProvider();
  const provisioned = await sandbox.provision({ botId: "bot", homePath: dataDir }, context);
  const row = {
    id: "computer",
    spaceId: "space",
    userId: "user",
    homeKey: "bot",
    kind: provisioned.kind,
    providerRef: seed.providerRef,
    scope: seed.scope ?? "dedicated",
    state: seed.state,
    controlHolder: seed.controlHolder ?? "none",
    controlLeaseId: seed.controlLeaseId ?? null,
    controlLeaseExpiresAt: seed.controlLeaseExpiresAt ?? null,
    controlBotId: seed.controlBotId ?? null,
    controlUserId: seed.controlUserId ?? null,
    maintenanceId: null,
    screenGeneration: 1,
    controlFence: 0,
    homeRevision: "empty",
    diskDismissedPercent: null as number | null,
    updatedAt: new Date(),
  };
  const matches = (where: Record<string, unknown>) => {
    for (const key of [
      "id",
      "spaceId",
      "state",
      "providerRef",
      "kind",
      "updatedAt",
      "maintenanceId",
      "controlFence",
      "controlHolder",
      "controlLeaseId",
      "controlLeaseExpiresAt",
      "controlBotId",
      "controlUserId",
    ] as const) {
      if (!(key in where)) continue;
      const expected = where[key];
      const actual = row[key];
      if (key === "state" && expected && typeof expected === "object") {
        const typed = expected as { equals?: string; notIn?: string[] };
        if (typed.notIn?.includes(row.state)) return false;
        if (typed.equals !== undefined && typed.equals !== row.state) return false;
      } else if (expected instanceof Date) {
        if (!(actual instanceof Date) || actual.getTime() !== expected.getTime()) return false;
      } else if (key === "updatedAt" && expected && typeof expected === "object") {
        const range = expected as { gte?: Date; lt?: Date };
        if (range.gte && row.updatedAt < range.gte) return false;
        if (range.lt && row.updatedAt >= range.lt) return false;
      } else if (expected === null) {
        if (actual !== null && actual !== undefined) return false;
      } else if (actual !== expected) {
        return false;
      }
    }
    return true;
  };
  const prisma = {
    space: { findUnique: vi.fn(async () => null) },
    spaceMember: { count: vi.fn(async () => 1) },
    bot: {
      findFirst: vi.fn(async () => ({
        id: "bot",
        spaceId: "space",
        userId: "user",
        thread: { id: "thread" },
        // A snapshot, like Prisma: later writes to the row must not rewrite this read.
        computer: { ...row },
      })),
    },
    user: { findUnique: vi.fn(async () => ({ computerSize: null })) },
    computer: {
      // The row plus the space relation the real plan lookup reads beside it.
      findUnique: vi.fn(async () => ({
        ...row,
        size: "standard",
        userId: "user",
        space: { computerSize: null, computerBrowser: null, organization: null },
      })),
      findUniqueOrThrow: vi.fn(async () => ({ ...row })),
      findFirst: vi.fn(async () => ({
        state: "running",
        restorePending: false,
        screenGeneration: 0,
      })),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          // Model the atomic scalar predicates the lifecycle and route claims fence on.
          if (!matches(where)) return { count: 0 };
          // Prisma's @updatedAt moves the stamp on every write unless the caller set it.
          const nextUpdatedAt =
            "updatedAt" in data ? data.updatedAt : new Date(row.updatedAt.getTime() + 1);
          const fence = data.controlFence as { increment?: number } | undefined;
          const controlFence = row.controlFence + (fence?.increment ?? 0);
          Object.assign(row, data, { controlFence, updatedAt: nextUpdatedAt });
          return { count: 1 };
        },
      ),
    },
    computerExecutionLease: {
      updateMany: vi.fn(async () => ({ count: 0 })),
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async () => (seed.liveExecutionLease ? { id: "live-lease" } : null)),
    },
    computerRun: {
      updateMany: vi.fn(async () => ({ count: 0 })),
      createMany: vi.fn(async () => ({ count: 1 })),
    },
    run: { findFirst: vi.fn(async () => otherRun) },
    $queryRaw: vi.fn(async () => []),
    $executeRaw: vi.fn(async () => 0),
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
  } as unknown as PrismaClient;
  const deps = {
    prisma,
    sandbox,
    home: new LocalAgentHomeStore(dataDir),
    dataDir,
    jobs: new InMemoryJobQueue(),
    events: {
      publishSpaceChange: vi.fn(),
      draftRecordingsOfLease: vi.fn(async () => []),
      releaseUserControl: vi.fn(
        async (input: { spaceId: string; computerId: string; leaseId: string }) => {
          const updated = await vi.mocked(prisma.computer.updateMany)({
            where: {
              id: input.computerId,
              spaceId: input.spaceId,
              controlLeaseId: input.leaseId,
            } as never,
            data: RELEASED_CONTROL as never,
          });
          return updated.count === 1;
        },
      ),
    },
    env: {
      defaultProvider: "fake",
      defaultModel: "fake-model",
      sandboxProvider: "fake",
      webOrigin: "https://web.example.test",
      screenProxySecret: "test-secret",
    },
  } as unknown as RouterDeps;
  return { prisma, sandbox, provisioned, row, deps };
}

async function computerRpc(deps: RouterDeps, action: "restart" | "boot") {
  const handler = new RPCHandler(createRouter(deps), {
    clientInterceptors: [onError((error, { path }) => handleRpcError(error, path))],
  });
  const json =
    action === "restart" ? { botId: "bot", expectedComputerId: "computer" } : { botId: "bot" };
  const { response } = await handler.handle(
    new Request(`https://api.example.test/rpc/computer/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ json }),
    }),
    {
      prefix: "/rpc",
      context: {
        actor: {
          userId: "user",
          spaceId: "space",
          email: "user@example.test",
          isDeploymentOwner: false,
        },
      },
    },
  );
  if (!response) throw new Error("no response");
  return response;
}

async function restart(deps: RouterDeps) {
  return computerRpc(deps, "restart");
}

async function boot(deps: RouterDeps) {
  return computerRpc(deps, "boot");
}

it("keeps the running guest when its replacement would exceed the computer allowance", async () => {
  const { row, sandbox, deps, prisma, provisioned } = await harness({
    state: "running",
    providerRef: null,
  });
  row.providerRef = provisioned.providerRef;
  const stop = vi.spyOn(sandbox, "stop");
  Object.assign(sandbox, { billsWhileRunning: () => true });
  Object.assign(prisma, {
    space: { findUnique: async () => ({ organizationId: "org" }) },
    deploymentSettings: { findUnique: async () => ({ modelCreditsEnabled: true }) },
    organization: {
      findUnique: async () => ({
        modelCredits: { mode: "credits" },
        billing: { creditAmountCents: 5000 },
      }),
    },
    computerAllowanceGrant: { aggregate: async () => ({ _sum: { amountCents: null } }) },
    $queryRaw: async () => [{ kind: row.kind, hours: 100 }],
  });

  expect((await restart(deps)).status).toBe(403);
  expect(prisma.computer.updateMany).not.toHaveBeenCalled();
  expect(stop).not.toHaveBeenCalled();
  expect(sandbox.boxes.get(provisioned.providerRef!)?.running).toBe(true);
});

it("force-stops a running computer, then boots it again", async () => {
  const { prisma, sandbox, provisioned, row, deps } = await harness({
    state: "running",
    providerRef: null,
  });
  row.providerRef = provisioned.providerRef;
  const stop = vi.spyOn(sandbox, "stop");
  const provision = vi.spyOn(sandbox, "provision");
  const response = await restart(deps);
  expect(response.status).toBe(200);
  expect(stop).toHaveBeenCalledOnce();
  // A normal stop keeps the machine reference; only a provider-confirmed loss clears it.
  const stoppedWrite = vi
    .mocked(prisma.computer.updateMany)
    .mock.calls.map((call) => call[0])
    .find((call) => call.data?.state === "stopped");
  expect(stoppedWrite?.data.providerRef).not.toBeNull();
  expect(provision).toHaveBeenCalled();
  expect(stop.mock.invocationCallOrder[0]!).toBeLessThan(provision.mock.invocationCallOrder[0]!);
  expect(row.state).toBe("running");
  expect(row.providerRef).toBeTruthy();
  expect(sandbox.boxes.get(row.providerRef!)?.running).toBe(true);
});

it("recovers a computer wedged in booting with a stale provider reference", async () => {
  const { sandbox, row, deps } = await harness({
    state: "booting",
    providerRef: "vm-gone",
  });
  row.homeRevision = "saved";
  // The wedged claim is long abandoned; a fresh one belongs to a live boot and must refuse.
  row.updatedAt = new Date(Date.now() - 10 * 60_000);
  const stop = vi.spyOn(sandbox, "stop");
  const response = await restart(deps);
  expect(response.status).toBe(200);
  expect(stop).toHaveBeenCalledOnce();
  expect(row.state).toBe("running");
  expect(row.providerRef).toBeTruthy();
  expect(sandbox.boxes.get(row.providerRef!)?.running).toBe(true);
});

it("refuses an empty restart if the only disk has disappeared", async () => {
  const { sandbox, row, deps } = await harness({ state: "running", providerRef: "vm-gone" });
  vi.spyOn(sandbox, "stop").mockRejectedValueOnce(
    Object.assign(new Error("sandbox removed"), { name: "SandboxNotFoundError" }),
  );
  expect((await restart(deps)).status).toBe(409);
  expect(row.providerRef).toBe("vm-gone");
  expect(row.state).not.toBe("running");
});

it("refuses to steal a fresh boot claim that may still be provisioning", async () => {
  const { sandbox, row, deps } = await harness({
    state: "booting",
    providerRef: "vm-live",
  });
  const stop = vi.spyOn(sandbox, "stop");
  const response = await restart(deps);
  expect(response.status).toBe(409);
  expect(stop).not.toHaveBeenCalled();
  expect(row.state).toBe("booting");
});

it("refuses an abandoned dedicated boot whose run lease is still live", async () => {
  const { sandbox, row, deps } = await harness(
    { state: "booting", providerRef: "vm-live" },
    { id: "live-run" },
  );
  row.updatedAt = new Date(Date.now() - 10 * 60_000);
  const stop = vi.spyOn(sandbox, "stop");
  const response = await restart(deps);
  expect(response.status).toBe(409);
  expect(stop).not.toHaveBeenCalled();
  expect(row.state).toBe("booting");
  expect(row.providerRef).toBe("vm-live");
});

it("refuses an abandoned Team boot that still holds its execution lease", async () => {
  const { sandbox, row, deps } = await harness({
    state: "booting",
    providerRef: "vm-live",
    scope: "team",
    liveExecutionLease: true,
  });
  row.updatedAt = new Date(Date.now() - 10 * 60_000);
  const stop = vi.spyOn(sandbox, "stop");
  const response = await restart(deps);
  expect(response.status).toBe(409);
  expect(stop).not.toHaveBeenCalled();
  expect(row.state).toBe("booting");
  expect(row.providerRef).toBe("vm-live");
});

it("refuses while another bot's run is using a shared computer", async () => {
  const { sandbox, provisioned, row, deps } = await harness(
    { state: "running", providerRef: null, scope: "team" },
    { id: "other-run" },
  );
  row.providerRef = provisioned.providerRef;
  const stop = vi.spyOn(sandbox, "stop");
  const response = await restart(deps);
  expect(response.status).toBe(409);
  expect(stop).not.toHaveBeenCalled();
  expect(row.state).toBe("running");
});

it("restores the claim and control when checking other Team runs fails", async () => {
  const originalExpiry = new Date(Date.now() + 60_000);
  const { prisma, sandbox, provisioned, row, deps } = await harness({
    state: "running",
    providerRef: null,
    scope: "team",
    controlHolder: "user",
    controlLeaseId: "lease-1",
    controlLeaseExpiresAt: originalExpiry,
    controlBotId: "bot",
    controlUserId: "user",
  });
  row.providerRef = provisioned.providerRef;
  const originalStamp = row.updatedAt;
  vi.mocked(prisma.run.findFirst).mockRejectedValueOnce(new Error("run lookup failed"));
  const stop = vi.spyOn(sandbox, "stop");
  const response = await restart(deps);
  expect(response.status).not.toBe(200);
  expect(stop).not.toHaveBeenCalled();
  expect(row.state).toBe("running");
  expect(row.updatedAt.getTime()).toBe(originalStamp.getTime());
  expect(row.controlHolder).toBe("user");
  expect(row.controlLeaseId).toBe("lease-1");
  expect(row.controlLeaseExpiresAt?.getTime()).toBe(originalExpiry.getTime());
});

it("finishes the restart when the old control lease expires during the stop", async () => {
  const { sandbox, provisioned, row, deps } = await harness({
    state: "running",
    providerRef: null,
    controlHolder: "user",
    controlLeaseId: "lease-1",
    controlLeaseExpiresAt: new Date(Date.now() - 60_000),
    controlBotId: "bot",
    controlUserId: "user",
  });
  row.providerRef = provisioned.providerRef;
  const realStop = sandbox.stop.bind(sandbox);
  let expired: boolean | undefined;
  let parked: { holder: string; leaseId: string | null; expiresAt: Date | null } | undefined;
  vi.spyOn(sandbox, "stop").mockImplementation(async (ref, ctx) => {
    parked = {
      holder: row.controlHolder,
      leaseId: row.controlLeaseId,
      expiresAt: row.controlLeaseExpiresAt,
    };
    expired = await expireComputerControl(deps, "computer", "lease-1");
    return realStop(ref, ctx);
  });
  const provision = vi.spyOn(sandbox, "provision");
  const response = await restart(deps);
  expect(response.status).toBe(200);
  expect(expired).toBe(false);
  expect(parked).toEqual({ holder: "none", leaseId: "lease-1", expiresAt: new Date(0) });
  expect(provision).toHaveBeenCalled();
  expect(row.state).toBe("running");
  expect(row.providerRef).toBeTruthy();
  expect(sandbox.boxes.get(row.providerRef!)?.running).toBe(true);
});

it("does not roll back a newer restart claim when the stop is refused", async () => {
  const { sandbox, provisioned, row, deps } = await harness({
    state: "running",
    providerRef: null,
  });
  row.providerRef = provisioned.providerRef;
  let newerStamp: Date | undefined;
  vi.spyOn(sandbox, "stop").mockImplementation(async () => {
    newerStamp = new Date(row.updatedAt.getTime() + 1_000);
    Object.assign(row, {
      state: "suspending",
      updatedAt: newerStamp,
      controlFence: row.controlFence + 1,
    });
    throw new Error("provider refused stop");
  });
  const response = await restart(deps);
  expect(response.status).not.toBe(200);
  expect(newerStamp).toBeDefined();
  expect(row.state).toBe("suspending");
  expect(row.updatedAt.getTime()).toBe(newerStamp!.getTime());
});

it("restores a claim whose stamp advanced through metadata writes before the stop is refused", async () => {
  const originalExpiry = new Date(Date.now() + 60_000);
  const { prisma, sandbox, provisioned, row, deps } = await harness({
    state: "running",
    providerRef: null,
    controlHolder: "user",
    controlLeaseId: "lease-1",
    controlLeaseExpiresAt: originalExpiry,
    controlBotId: "bot",
    controlUserId: "user",
  });
  row.providerRef = provisioned.providerRef;
  const originalStamp = row.updatedAt;
  let advancedStamp: Date | undefined;
  vi.spyOn(sandbox, "stop").mockImplementation(async () => {
    const written = await prisma.computer.updateMany({
      where: { id: "computer", state: "suspending", controlFence: 1 },
      data: { homeRevision: "rev-during-stop", diskDismissedPercent: 82 },
    });
    expect(written.count).toBe(1);
    advancedStamp = row.updatedAt;
    throw new Error("provider refused stop");
  });
  const response = await restart(deps);
  expect(response.status).not.toBe(200);
  expect(advancedStamp!.getTime()).toBeGreaterThan(originalStamp.getTime());
  expect(row.state).toBe("running");
  expect(row.updatedAt.getTime()).toBe(originalStamp.getTime());
  expect(row.controlHolder).toBe("user");
  expect(row.controlLeaseId).toBe("lease-1");
  expect(row.controlLeaseExpiresAt?.getTime()).toBe(originalExpiry.getTime());
  expect(row.controlBotId).toBe("bot");
  expect(row.controlUserId).toBe("user");
  expect(row.homeRevision).toBe("rev-during-stop");
  expect(row.diskDismissedPercent).toBe(82);
  expect(sandbox.boxes.get(row.providerRef!)?.running).toBe(true);
});

it.each([
  { when: "half a lease", offset: EXECUTION_LEASE_MS / 2 },
  { when: "a full lease", offset: EXECUTION_LEASE_MS },
])(
  "refuses to finish a restart whose claim stamp moved $when during the stop",
  async ({ offset }) => {
    const { prisma, sandbox, provisioned, row, deps } = await harness({
      state: "running",
      providerRef: null,
    });
    row.providerRef = provisioned.providerRef;
    const provision = vi.spyOn(sandbox, "provision");
    const realStop = sandbox.stop.bind(sandbox);
    let movedStamp: Date | undefined;
    vi.spyOn(sandbox, "stop").mockImplementation(async (ref, ctx) => {
      movedStamp = new Date(row.updatedAt.getTime() + offset);
      const moved = await prisma.computer.updateMany({
        where: { id: "computer", state: "suspending", controlFence: 1 },
        data: { updatedAt: movedStamp, homeRevision: "rev-later" },
      });
      expect(moved.count).toBe(1);
      return realStop(ref, ctx);
    });
    const response = await restart(deps);
    expect(response.status).toBe(409);
    expect(provision).not.toHaveBeenCalled();
    expect(row.state).toBe("suspending");
    expect(row.updatedAt.getTime()).toBe(movedStamp!.getTime());
    expect(row.homeRevision).toBe("rev-later");
    expect(sandbox.boxes.get(row.providerRef!)?.running).toBe(false);
  },
);

it("restores a running computer and idle sleep when the provider refuses the stop", async () => {
  const { sandbox, provisioned, row, deps } = await harness({
    state: "running",
    providerRef: null,
  });
  row.providerRef = provisioned.providerRef;
  const originalStamp = row.updatedAt;
  vi.spyOn(sandbox, "stop").mockRejectedValue(new Error("provider refused stop"));
  const enqueue = vi.spyOn(deps.jobs, "enqueue");
  const response = await restart(deps);
  expect(response.status).not.toBe(200);
  expect(row.state).toBe("running");
  expect(row.updatedAt.getTime()).toBe(originalStamp.getTime());
  expect(enqueue).toHaveBeenCalledWith(
    expect.objectContaining({ name: "computer.sleep", payload: { computerId: "computer" } }),
  );
});

it("does not restore running when recording the stopped row fails after the guest stopped", async () => {
  const { prisma, sandbox, provisioned, row, deps } = await harness({
    state: "running",
    providerRef: null,
  });
  row.providerRef = provisioned.providerRef;
  const updateMany = vi.mocked(prisma.computer.updateMany) as unknown as {
    getMockImplementation(): ((args: unknown) => Promise<unknown>) | undefined;
    mockImplementation(fn: (args: { data?: unknown }) => Promise<unknown>): void;
  };
  const realUpdateMany = updateMany.getMockImplementation()!;
  updateMany.mockImplementation(async (args) => {
    if ((args.data as Record<string, unknown> | undefined)?.state === "stopped") {
      throw new Error("database unavailable");
    }
    return realUpdateMany(args);
  });
  const stop = vi.spyOn(sandbox, "stop");
  const provision = vi.spyOn(sandbox, "provision");
  const response = await restart(deps);
  expect(response.status).not.toBe(200);
  expect(stop).toHaveBeenCalledOnce();
  expect(row.state).toBe("suspending");
  expect(sandbox.boxes.get(row.providerRef!)?.running).toBe(false);
  expect(provision).not.toHaveBeenCalled();
});

it("boots the stopped computer even when recording its run end fails", async () => {
  const { prisma, sandbox, provisioned, row, deps } = await harness({
    state: "running",
    providerRef: null,
  });
  row.providerRef = provisioned.providerRef;
  vi.mocked(prisma.computerRun.updateMany).mockRejectedValueOnce(new Error("run end write failed"));
  const provision = vi.spyOn(sandbox, "provision");
  const response = await restart(deps);
  expect(response.status).toBe(200);
  expect(
    vi
      .mocked(prisma.computerRun.updateMany)
      .mock.calls.some((call) => call[0]?.data?.endReason === "stopped"),
  ).toBe(true);
  expect(provision).toHaveBeenCalled();
  expect(row.state).toBe("running");
  expect(sandbox.boxes.get(row.providerRef!)?.running).toBe(true);
});

it.each(["stopped write failure", "stop aborted at deadline"] as const)(
  "boots an abandoned force restart with a parked user control after %s",
  async (failure) => {
    const { prisma, sandbox, provisioned, row, deps } = await harness({
      state: "running",
      providerRef: null,
      controlHolder: "user",
      controlLeaseId: "lease-1",
      controlLeaseExpiresAt: new Date(Date.now() + 60_000),
      controlBotId: "bot",
      controlUserId: "user",
    });
    row.providerRef = provisioned.providerRef;
    if (failure === "stopped write failure") {
      const updateMany = vi.mocked(prisma.computer.updateMany) as unknown as {
        getMockImplementation(): ((args: unknown) => Promise<unknown>) | undefined;
        mockImplementation(fn: (args: { data?: unknown }) => Promise<unknown>): void;
      };
      const realUpdateMany = updateMany.getMockImplementation()!;
      updateMany.mockImplementation(async (args) => {
        if ((args.data as Record<string, unknown> | undefined)?.state === "stopped") {
          throw new Error("database unavailable");
        }
        return realUpdateMany(args);
      });
      const failed = await restart(deps);
      updateMany.mockImplementation(realUpdateMany);
      expect(failed.status).not.toBe(200);
    } else {
      const realTimeout = AbortSignal.timeout.bind(AbortSignal);
      const deadline = new AbortController();
      const timeout = vi
        .spyOn(AbortSignal, "timeout")
        .mockImplementation((ms) => (ms === 120_000 ? deadline.signal : realTimeout(ms)));
      vi.spyOn(sandbox, "stop").mockImplementationOnce(() => {
        deadline.abort(new DOMException("The operation timed out.", "TimeoutError"));
        return new Promise<void>(() => {});
      });
      const failed = await restart(deps);
      timeout.mockRestore();
      expect(failed.status).not.toBe(200);
    }
    expect(row).toMatchObject({
      state: "suspending",
      controlHolder: "none",
      controlLeaseId: "lease-1",
      controlLeaseExpiresAt: new Date(0),
      controlBotId: "bot",
      controlUserId: "user",
    });
    row.updatedAt = new Date(Date.now() - 10 * 60_000);
    const realSetTimeout = globalThis.setTimeout;
    vi.stubGlobal("setTimeout", ((fn: (...args: never[]) => void, _ms?: number, ...args: never[]) =>
      realSetTimeout(fn, 0, ...args)) as unknown as typeof setTimeout);
    let status = 0;
    try {
      status = (await boot(deps)).status;
    } finally {
      vi.unstubAllGlobals();
    }
    expect(status).toBe(200);
    expect(row).toMatchObject({
      state: "running",
      controlHolder: "none",
      controlLeaseId: null,
      controlLeaseExpiresAt: null,
      controlBotId: null,
      controlUserId: null,
    });
    expect(row.providerRef).toBeTruthy();
    expect(sandbox.boxes.get(row.providerRef!)?.running).toBe(true);
  },
);
