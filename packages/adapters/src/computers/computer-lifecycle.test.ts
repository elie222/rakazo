import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  AdapterContext,
  AgentHomeStore,
  CommandRequest,
  ComputerRef,
  JobPublisher,
  JobTransaction,
  LocalVmProvisionOptions,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import {
  machineCleanupJobKey,
  SandboxAllowanceUsedError,
  SandboxDamagedError,
  SandboxProvisionCleanupError,
  SandboxSizeUnavailableError,
  SandboxUnresponsiveError,
} from "@rakazo/adapter-kit";
import type { LocalComputerResources } from "@rakazo/contracts";
import { COMPUTER_HOST_SWITCH_ERROR } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import type * as Db from "@rakazo/db";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  clearThread,
  computerLeaseTopic,
  computerServesBot,
  deploymentModelChangesScope,
  planComputerStart,
} from "@rakazo/db";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { describe, expect, it, vi } from "vitest";
import { InMemoryRealtimeFanout } from "../notifications/realtime.js";
import { FakeSandboxProvider } from "../providers/computer/fake/fake-sandbox.js";
import { LocalAgentHomeStore } from "../storage/home.js";
import { saveLimitDisk } from "./computer-disk.js";
import {
  acquireComputerExecutionLease,
  acquireDedicatedScreenLeaseFence,
  ComputerBusyError,
  ComputerRecoveryRequiredError,
  EXECUTION_LEASE_MS,
  holdComputerExecutionLeaseForTakeover,
  provisionComputer,
  recoverAbandonedBoot,
  releaseComputerExecutionLease,
  renewComputerExecutionLease,
  replaceComputer,
  screenLeaseIdForRun,
  waitForRunComputerLease,
} from "./computer-lifecycle.js";
import { checkpointComputerWorkspace } from "./computer-workspace.js";
import { ConfiguredSandbox } from "./sandbox/configured-sandbox.js";
import { HostAwareSandbox } from "./sandbox/host-aware-sandbox.js";
import {
  SandboxPausedError,
  SandboxUnsafeStopError,
  sandboxNotFoundError,
} from "./sandbox/sandbox-errors.js";

// The plan's size is read from billing, which these Prisma doubles do not model.
vi.mock("@rakazo/db", async (importOriginal) => ({
  ...(await importOriginal<typeof Db>()),
  planComputerSize: vi.fn(async () => "standard"),
  planComputerStart: vi.fn(async () => ({ size: "standard", trial: false })),
}));

/**
 * The hand-built clients here model single statements. A transaction on one runs its statements
 * against that same client, so a test reads what the transaction wrote where it always did.
 */
function transactional<T extends object>(client: T): PrismaClient {
  return Object.assign(client, {
    $transaction: (work: (tx: T) => unknown) => work(client),
  }) as unknown as PrismaClient;
}

/** A queue that only notes the keyed jobs a transaction removed. */
function jobQueue() {
  const cancelIn = vi.fn(async (_tx: JobTransaction, _key: string) => undefined);
  return {
    enqueue: vi.fn().mockResolvedValue(undefined),
    cancel: vi.fn().mockResolvedValue(undefined),
    cancelIn,
  } as unknown as JobPublisher & { cancelIn: typeof cancelIn };
}

function localComputerHarness(
  options: {
    kind?: ComputerRef["kind"];
    storedKind?: string;
    deployment?: LocalComputerResources;
    bot?: LocalComputerResources;
    provision?: ReturnType<typeof vi.fn>;
    prepare?: ReturnType<typeof vi.fn>;
    localSizing?: { memoryGb: number; cpus: number };
    activeComputers?: Array<{ localMemoryGb: number | null }>;
    stateful?: boolean;
    hostAware?: { hostEnabled: () => boolean | Promise<boolean> };
    row?: Partial<{
      state: string;
      scope: string;
      providerRef: string | null;
      localMemoryGb: number | null;
      controlHolder: string;
      homeRevision: string;
    }>;
  } = {},
) {
  const kind = options.kind ?? "local-vm";
  const row = {
    id: "computer-1",
    homeKey: "bot-1",
    spaceId: "workspace-1",
    userId: "user-1",
    providerRef: "rakazo-new",
    kind: options.storedKind ?? kind,
    scope: "dedicated",
    state: "stopped",
    localMemoryGb: null,
    updatedAt: new Date("2024-01-01T00:00:00.000Z"),
    autoRecoveredAt: null,
    homeRevisionAt: null,
    restorePending: false,
    maintenanceId: null,
    controlHolder: "none",
    controlLeaseId: null,
    ...options.row,
  };
  const updateMany = options.stateful
    ? vi.fn(
        async (args: {
          where?: { state?: string; updatedAt?: Date };
          data?: Record<string, unknown>;
        }) => {
          if (typeof args.where?.state === "string" && args.where.state !== row.state)
            return { count: 0 };
          if (
            args.where?.updatedAt instanceof Date &&
            args.where.updatedAt.getTime() !== row.updatedAt.getTime()
          )
            return { count: 0 };
          Object.assign(row, args.data ?? {});
          return { count: 1 };
        },
      )
    : vi.fn().mockResolvedValue({ count: 1 });
  const prisma = transactional({
    $queryRaw: vi.fn().mockResolvedValue([]),
    $executeRaw: vi.fn().mockResolvedValue(0),
    space: { findUnique: vi.fn().mockResolvedValue(null) },
    user: { findUnique: vi.fn().mockResolvedValue(null) },
    computer: {
      findUniqueOrThrow: vi.fn(async () => ({ ...row })),
      findFirst: vi.fn(async () => ({
        state: row.state,
        restorePending: row.restorePending,
        screenGeneration: 0,
      })),
      findMany: vi.fn().mockResolvedValue(options.activeComputers ?? []),
      updateMany,
    },
    run: { findFirst: vi.fn().mockResolvedValue(null) },
    computerRun: {
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      createMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    computerExecutionLease: { findFirst: vi.fn().mockResolvedValue(null) },
    deploymentSettings: {
      findUnique: vi
        .fn()
        .mockResolvedValue(options.deployment ? { localResources: options.deployment } : null),
    },
    bot: {
      findFirst: vi
        .fn()
        .mockResolvedValue(options.bot ? { id: "bot-1", localResources: options.bot } : null),
    },
  });
  const ref: ComputerRef = {
    id: "computer-1",
    botId: "bot-1",
    kind,
    providerRef: row.providerRef ?? "rakazo-new",
  };
  const provision = options.provision ?? vi.fn().mockResolvedValue(ref);
  const prepare = options.prepare ?? vi.fn().mockResolvedValue(undefined);
  const destroy = vi.fn().mockResolvedValue(undefined);
  const stop = vi.fn().mockResolvedValue(undefined);
  const releaseScreen = vi.fn().mockResolvedValue(undefined);
  const exportWorkspace = vi.fn(async function* () {});
  const provider = (id: ComputerRef["kind"], provide: ReturnType<typeof vi.fn>) =>
    ({
      describe: () => ({
        id,
        ...(options.localSizing ? { capabilities: { localSizing: options.localSizing } } : {}),
      }),
      provision: provide,
      prepare,
      async *execute() {
        yield { type: "exit", code: 0 };
      },
      importWorkspace: vi.fn(),
      exportWorkspace,
      destroy,
      stop,
      releaseScreen,
    }) as unknown as SandboxProvider;
  const hostProvision = vi.fn().mockResolvedValue({
    ...ref,
    kind: "desktop",
    providerRef: "rakazo-host",
    fresh: true,
  } satisfies ComputerRef);
  const hostAware = options.hostAware;
  const sandbox = hostAware
    ? new HostAwareSandbox(
        provider(kind, provision),
        provider("desktop", hostProvision),
        async () => hostAware.hostEnabled(),
      )
    : provider(kind, provision);
  return {
    prisma,
    sandbox,
    row,
    provision,
    hostProvision,
    publishSpaceChange: vi.fn(async () => {}),
    destroy,
    stop,
    releaseScreen,
    exportWorkspace,
    updateMany,
  };
}

function expectMemoryUpdate(
  harness: ReturnType<typeof localComputerHarness>,
  at: "first" | "last",
  state: string,
  localMemoryGb: number | null,
) {
  const expected = expect.objectContaining({
    data: expect.objectContaining({ state, localMemoryGb }),
  });
  if (at === "first") expect(harness.updateMany).toHaveBeenNthCalledWith(1, expected);
  else expect(harness.updateMany).toHaveBeenLastCalledWith(expected);
}

async function expectLocalHostSwitchRefused(
  harness: ReturnType<typeof localComputerHarness>,
  options: { mode?: Parameters<typeof replaceComputer>[2] } = {},
) {
  const before = { ...harness.row };
  await expect(runLocalProvision(harness, options)).rejects.toMatchObject({
    name: "ClientError",
    kind: "CONFLICT",
    message: COMPUTER_HOST_SWITCH_ERROR,
  });
  expect(harness.updateMany).not.toHaveBeenCalled();
  expect(harness.provision).not.toHaveBeenCalled();
  expect(harness.stop).not.toHaveBeenCalled();
  expect(harness.destroy).not.toHaveBeenCalled();
  expect(harness.releaseScreen).not.toHaveBeenCalled();
  expect(harness.exportWorkspace).not.toHaveBeenCalled();
  expect(harness.publishSpaceChange).not.toHaveBeenCalled();
  expect(harness.row).toEqual(before);
}

async function runLocalProvision(
  harness: ReturnType<typeof localComputerHarness>,
  options: { hostMemoryBytes?: number; mode?: Parameters<typeof replaceComputer>[2] } = {},
) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-local-computer-"));
  try {
    const deps = {
      prisma: harness.prisma,
      hostMemoryBytes: options.hostMemoryBytes ?? 12 * 1024 ** 3,
      sandbox: harness.sandbox,
      home: new LocalAgentHomeStore(dataDir),
      jobs: jobQueue(),
      events: { publishSpaceChange: harness.publishSpaceChange } as unknown as ThreadEvents,
      dataDir,
    };
    return options.mode
      ? await replaceComputer(deps, harness.row.id, options.mode, context)
      : await provisionComputer(
          deps,
          harness.row.id,
          harness.row.scope === "team"
            ? {
                ...context,
                runId: "reclaim",
                screenLeaseId: screenLeaseIdForRun(null, "reclaim", 1),
              }
            : context,
        );
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

const context = {
  operationId: "test",
  traceId: "test",
  spaceId: "workspace-1",
  userId: "user-1",
  botId: "bot-1",
  signal: new AbortController().signal,
} satisfies AdapterContext;
const rollbackContext = { ...context, signal: expect.objectContaining({ aborted: false }) };

describe("computer provisioning", () => {
  it("provisions a Private Computer with Wuying selected", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-private-provision-"));
    const ref: ComputerRef = {
      id: "computer-1",
      botId: "bot-1",
      kind: "wuying",
      providerRef: "ecd-fake",
    };
    const prisma = transactional({
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          ...ref,
          homeKey: "bot-1",
          scope: "dedicated",
          state: "stopped",
          updatedAt: new Date("2024-01-01T00:00:00.000Z"),
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      computerRun: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        createMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    });
    const provision = vi.fn().mockResolvedValue(ref);
    const sandbox = {
      describe: () => ({ id: "wuying" }),
      provision,
      prepare: vi.fn().mockResolvedValue(undefined),
    } as unknown as SandboxProvider;

    try {
      await expect(
        provisionComputer(
          {
            prisma,
            sandbox,
            home: {} as AgentHomeStore,
            jobs: jobQueue(),
            events: {} as ThreadEvents,
            dataDir,
          },
          "computer-1",
          context,
        ),
      ).resolves.toEqual({ ...ref, startSize: "standard" });
      expect(provision).toHaveBeenCalledOnce();
      expect(prisma.computer.updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ state: "running" }) }),
      );
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("passes configured local resources only when the provision kind declares them", async () => {
    const resources = {
      memoryGb: 6,
      cpus: 4,
      screenTimeoutSeconds: 30,
      autoRecovery: true,
    } as const;

    const configured = localComputerHarness({ deployment: resources });
    await runLocalProvision(configured);
    expect(configured.provision.mock.calls[0]?.[0].localResources).toEqual({
      memoryGb: 6,
      cpus: 4,
    });

    const overridden = localComputerHarness({
      deployment: { ...resources, memoryGb: 2, cpus: 2 },
      bot: { ...resources, memoryGb: 8, cpus: 1 },
    });
    await runLocalProvision(overridden);
    expect(overridden.provision.mock.calls[0]?.[0].localResources).toEqual({
      memoryGb: 8,
      cpus: 1,
    });

    const unconfigured = localComputerHarness();
    await runLocalProvision(unconfigured);
    expect(unconfigured.provision.mock.calls[0]?.[0]).not.toHaveProperty("localResources");

    // When provisionKind is absent, the provisioned kind comes from describe(), not the row.
    const describedLocal = localComputerHarness({
      storedKind: "fake",
      kind: "local-vm",
      deployment: resources,
    });
    await runLocalProvision(describedLocal);
    expect(describedLocal.provision.mock.calls[0]?.[0].localResources).toEqual({
      memoryGb: 6,
      cpus: 4,
    });

    const storedLocal = localComputerHarness({ storedKind: "local-vm", kind: "fake" });
    await runLocalProvision(storedLocal);
    expect(storedLocal.provision.mock.calls[0]?.[0]).not.toHaveProperty("localResources");
    expect(storedLocal.prisma.deploymentSettings.findUnique).not.toHaveBeenCalled();
    expect(storedLocal.prisma.bot.findFirst).not.toHaveBeenCalled();
  });

  it("blocks an over-budget local override before provisioning and rolls back its allocation", async () => {
    const harness = localComputerHarness({
      deployment: { memoryGb: 2, cpus: 2, screenTimeoutSeconds: 30, autoRecovery: true },
      bot: { memoryGb: 8, cpus: 2, screenTimeoutSeconds: 30, autoRecovery: true },
      activeComputers: [{ localMemoryGb: 4 }],
    });
    await expect(runLocalProvision(harness)).rejects.toMatchObject({ kind: "CONFLICT" });
    expect(harness.provision).not.toHaveBeenCalled();
    expectMemoryUpdate(harness, "first", "booting", 8);
    expectMemoryUpdate(harness, "last", "stopped", null);
    expect(harness.destroy).not.toHaveBeenCalled();
    expect(harness.publishSpaceChange.mock.calls).toEqual([
      [deploymentModelChangesScope, "computerUpdates"],
      [deploymentModelChangesScope, "computerUpdates"],
    ]);
  });

  it("blocks a local computer at its deployment defaults when active VMs leave no headroom", async () => {
    const harness = localComputerHarness({
      deployment: { memoryGb: 4, cpus: 2, screenTimeoutSeconds: 30, autoRecovery: true },
      activeComputers: [{ localMemoryGb: 8 }],
    });
    await expect(runLocalProvision(harness)).rejects.toMatchObject({ kind: "CONFLICT" });
    expect(harness.provision).not.toHaveBeenCalled();
    expectMemoryUpdate(harness, "last", "stopped", null);
  });

  it("reconnects to a live guest above the new memory setting and keeps its snapshot", async () => {
    const harness = localComputerHarness({
      deployment: { memoryGb: 8, cpus: 2, screenTimeoutSeconds: 30, autoRecovery: true },
      row: { state: "running", localMemoryGb: 4 },
      activeComputers: [{ localMemoryGb: 4 }],
    });
    await expect(runLocalProvision(harness)).resolves.toMatchObject({ providerRef: "rakazo-new" });
    expect(harness.provision).toHaveBeenCalledOnce();
    expect(harness.prisma.computer.findMany).not.toHaveBeenCalled();
    expectMemoryUpdate(harness, "first", "booting", 8);
    expectMemoryUpdate(harness, "last", "running", 4);
  });

  it.each([
    { state: "running", localMemoryGb: 8 },
    { state: "error", localMemoryGb: null },
  ])(
    "reserves the memory a restarted guest was created with (from $state)",
    async ({ state, localMemoryGb }) => {
      const harness = localComputerHarness({
        deployment: { memoryGb: 2, cpus: 2, screenTimeoutSeconds: 30, autoRecovery: true },
        row: { state, localMemoryGb },
        provision: vi.fn(async () => ({
          id: "computer-1",
          botId: "bot-1",
          kind: "local-vm" as const,
          providerRef: "rakazo-new",
          fresh: false,
          started: true,
          memoryGb: 8,
        })),
      });
      await runLocalProvision(harness);
      expectMemoryUpdate(harness, "last", "running", 8);
    },
  );

  it.each([
    { hostGb: 16, outcome: "refuses", state: "stopped", localMemoryGb: null },
    { hostGb: 32, outcome: "allows", state: "running", localMemoryGb: 8 },
  ])(
    "$outcome restarting a guest larger than the new setting on a $hostGb GB host",
    async ({ hostGb, state, localMemoryGb }) => {
      const start = vi.fn();
      const harness = localComputerHarness({
        deployment: { memoryGb: 2, cpus: 2, screenTimeoutSeconds: 30, autoRecovery: true },
        activeComputers: [{ localMemoryGb: 8 }],
        provision: vi.fn(async (request: LocalVmProvisionOptions) => {
          await request.beforeLocalVmRestart?.(8);
          expect(harness.updateMany).toHaveBeenLastCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ localMemoryGb: 8 }) }),
          );
          start();
          return {
            id: "computer-1",
            botId: "bot-1",
            kind: "local-vm" as const,
            providerRef: "rakazo-new",
            fresh: false,
            started: true,
            memoryGb: 8,
          };
        }),
      });
      const provisioning = runLocalProvision(harness, { hostMemoryBytes: hostGb * 1024 ** 3 });
      if (state === "stopped")
        await expect(provisioning).rejects.toMatchObject({ kind: "CONFLICT" });
      else await provisioning;
      expect(start).toHaveBeenCalledTimes(state === "running" ? 1 : 0);
      expectMemoryUpdate(harness, "first", "booting", 2);
      expectMemoryUpdate(harness, "last", state, localMemoryGb);
    },
  );

  it.each([
    { restarts: true, outcome: "restarts it at its own size" },
    { restarts: false, outcome: "refuses a replacement at the new size" },
  ])(
    "with a stopped guest smaller than a setting that does not fit, $outcome",
    async ({ restarts }) => {
      const harness = localComputerHarness({
        deployment: { memoryGb: 8, cpus: 2, screenTimeoutSeconds: 30, autoRecovery: true },
        row: { state: "error", localMemoryGb: null },
        activeComputers: [{ localMemoryGb: 8 }],
        provision: vi.fn(async (request: LocalVmProvisionOptions) => {
          if (restarts) await request.beforeLocalVmRestart?.(2);
          else await request.beforeLocalVmCreate?.();
          return {
            id: "computer-1",
            botId: "bot-1",
            kind: "local-vm" as const,
            providerRef: "rakazo-new",
            fresh: false,
            started: true,
            memoryGb: 2,
          };
        }),
      });
      Object.assign(harness.sandbox, { isStopped: vi.fn().mockResolvedValue(true) });
      const provisioning = runLocalProvision(harness, { hostMemoryBytes: 16 * 1024 ** 3 });
      if (restarts) await provisioning;
      else await expect(provisioning).rejects.toMatchObject({ kind: "CONFLICT" });
      expect(harness.provision).toHaveBeenCalledOnce();
      expectMemoryUpdate(harness, "last", restarts ? "running" : "error", restarts ? 2 : null);
    },
  );

  describe("restarting a stopped guest that keeps its own size", () => {
    const guest = (memoryGb: number, overrides: Partial<ComputerRef> = {}): ComputerRef => ({
      id: "computer-1",
      botId: "bot-1",
      kind: "local-vm",
      providerRef: "rakazo-new",
      fresh: false,
      started: true,
      memoryGb,
      ...overrides,
    });
    const settings = {
      memoryGb: 8,
      cpus: 2,
      screenTimeoutSeconds: 30,
      autoRecovery: true,
    } as const;
    const hostMemoryBytes = 16 * 1024 ** 3;

    it("checks it even when an interrupted boot already reserved it", async () => {
      const harness = localComputerHarness({
        deployment: settings,
        row: { state: "booting", scope: "team", localMemoryGb: 8 },
        activeComputers: [{ localMemoryGb: 8 }],
        provision: vi.fn(async (request: LocalVmProvisionOptions) => {
          await request.beforeLocalVmRestart?.(8);
          return guest(8);
        }),
      });
      await expect(runLocalProvision(harness, { hostMemoryBytes })).rejects.toMatchObject({
        kind: "CONFLICT",
      });
      expectMemoryUpdate(harness, "last", "error", null);
    });

    it("keeps the requested size reserved while recovery may replace it", async () => {
      const harness = localComputerHarness({
        deployment: settings,
        row: { state: "error", localMemoryGb: null },
        stateful: true,
        prepare: vi.fn().mockRejectedValueOnce(new SandboxDamagedError()).mockResolvedValue(null),
        provision: vi
          .fn()
          .mockImplementationOnce(async (request: LocalVmProvisionOptions) => {
            await request.beforeLocalVmRestart?.(2);
            return guest(2);
          })
          .mockImplementationOnce(async () => {
            expect(harness.row.localMemoryGb).toBe(8);
            return guest(8, { providerRef: "rakazo-next", fresh: true, started: false });
          }),
      });
      await runLocalProvision(harness, { hostMemoryBytes });
      expect(harness.provision).toHaveBeenCalledTimes(2);
      expect(harness.row).toMatchObject({ state: "running", localMemoryGb: 8 });
    });

    it("records its size when setup fails and it stays up", async () => {
      const harness = localComputerHarness({
        localSizing: { memoryGb: 2, cpus: 2 },
        row: { state: "running", localMemoryGb: null },
        provision: vi.fn(async (request: LocalVmProvisionOptions) => {
          await request.beforeLocalVmRestart?.(8);
          return guest(8);
        }),
        prepare: vi.fn().mockRejectedValue(new Error("setup failed")),
      });
      await expect(runLocalProvision(harness, { hostMemoryBytes })).rejects.toThrow("setup failed");
      expect(harness.stop).not.toHaveBeenCalled();
      expectMemoryUpdate(harness, "last", "running", 8);
    });

    it.each(["running", "error"])("releases it when it fails to start (from %s)", async (state) => {
      const harness = localComputerHarness({
        deployment: settings,
        row: { state, localMemoryGb: 8 },
        provision: vi.fn(async (request: LocalVmProvisionOptions) => {
          await request.beforeLocalVmRestart?.(8);
          throw new Error("did not start");
        }),
      });
      await expect(runLocalProvision(harness, { hostMemoryBytes })).rejects.toThrow(
        "did not start",
      );
      expectMemoryUpdate(harness, "last", "error", null);
    });
  });

  it("refuses a reconnect replacement when the new allocation does not fit", async () => {
    const harness = localComputerHarness({
      deployment: { memoryGb: 8, cpus: 2, screenTimeoutSeconds: 30, autoRecovery: true },
      row: { state: "running", localMemoryGb: 4 },
      activeComputers: [{ localMemoryGb: 4 }],
      provision: vi.fn(async (request: { beforeLocalVmCreate?: () => Promise<void> }) => {
        await request.beforeLocalVmCreate?.();
        return {
          id: "computer-1",
          botId: "bot-1",
          kind: "local-vm" as const,
          providerRef: "rakazo-replacement",
          fresh: true,
        };
      }),
    });
    await expect(runLocalProvision(harness)).rejects.toMatchObject({ kind: "CONFLICT" });
    expect(harness.provision).toHaveBeenCalledOnce();
    // The provider only requests capacity after confirming the previous guest is gone.
    expectMemoryUpdate(harness, "last", "error", null);
  });

  it("refuses a charged running local guest before calling a successful remote provider, then switches after stopping", async () => {
    const harness = localComputerHarness({
      kind: "fake",
      storedKind: "local-vm",
      row: { state: "running", localMemoryGb: 4 },
      stateful: true,
    });
    await expectLocalHostSwitchRefused(harness);
    harness.row.state = "stopped";
    await expect(runLocalProvision(harness)).resolves.toMatchObject({ kind: "fake" });
    expect(harness.provision).toHaveBeenCalledOnce();
    expectMemoryUpdate(harness, "last", "running", null);
    expect(harness.row).toMatchObject({ state: "running", kind: "fake", localMemoryGb: null });
  });

  it("refuses a legacy live local VM with no memory snapshot from switching to a remote provider", async () => {
    const harness = localComputerHarness({
      kind: "fake",
      storedKind: "local-vm",
      row: { state: "running", localMemoryGb: null },
      stateful: true,
    });
    await expectLocalHostSwitchRefused(harness);
  });

  it("refuses to switch a failed cleanup to a remote provider before claiming", async () => {
    const harness = localComputerHarness({
      kind: "fake",
      storedKind: "local-vm",
      row: { state: "error", localMemoryGb: 8 },
      stateful: true,
    });
    await expectLocalHostSwitchRefused(harness);
  });

  it.each([
    { storedKind: "docker", localMemoryGb: 8, charge: 8 },
    { storedKind: "local-vm", localMemoryGb: null, charge: 4 },
  ])(
    "makes an abandoned $storedKind boot recoverable after a host change without freeing memory",
    async ({ storedKind, localMemoryGb, charge }) => {
      const harness = localComputerHarness({
        storedKind,
        localSizing: { memoryGb: 4, cpus: 2 },
        row: { state: "booting", scope: "team", localMemoryGb },
        stateful: true,
      });
      const settings = { provider: "fake", values: {} };
      harness.sandbox = new ConfiguredSandbox(
        harness.sandbox,
        async () => ({ provider: settings.provider, settings }),
        { createProvider: async () => new FakeSandboxProvider() },
      );
      const { providerRef, updatedAt } = harness.row;
      await expect(runLocalProvision(harness)).rejects.toMatchObject({
        kind: "CONFLICT",
        message: COMPUTER_HOST_SWITCH_ERROR,
      });
      expect(harness.provision).not.toHaveBeenCalled();
      expect(harness.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ state: "booting", updatedAt }),
        }),
      );
      expect(harness.row).toMatchObject({
        state: "error",
        kind: storedKind,
        providerRef,
        localMemoryGb: charge,
      });
      expect(harness.publishSpaceChange).toHaveBeenCalledWith(
        deploymentModelChangesScope,
        "computerUpdates",
      );
      const retry = localComputerHarness({ storedKind, row: harness.row, stateful: true });
      await expect(runLocalProvision(retry)).resolves.toMatchObject({ kind: "local-vm" });
      expect(retry.row.state).toBe("running");
    },
  );

  it.each(["stopped", "suspended"])(
    "switches a %s local computer with a stale snapshot to a remote provider and clears the snapshot",
    async (state) => {
      const harness = localComputerHarness({
        kind: "fake",
        storedKind: "local-vm",
        row: { state, localMemoryGb: 8 },
        stateful: true,
      });
      await expect(runLocalProvision(harness)).resolves.toMatchObject({ kind: "fake" });
      expect(harness.provision).toHaveBeenCalledOnce();
      expectMemoryUpdate(harness, "first", "booting", null);
      expectMemoryUpdate(harness, "last", "running", null);
      expect(harness.row).toMatchObject({
        state: "running",
        kind: "fake",
        localMemoryGb: null,
      });
      expect(harness.stop).not.toHaveBeenCalled();
      expect(harness.destroy).not.toHaveBeenCalled();
    },
  );

  it("leaves providers without local resources untouched", async () => {
    const harness = localComputerHarness({ kind: "fake" });
    await runLocalProvision(harness);
    expect(harness.provision).toHaveBeenCalledOnce();
    expect(harness.provision.mock.calls[0]?.[0]).not.toHaveProperty("localResources");
    expect(harness.prisma.deploymentSettings.findUnique).not.toHaveBeenCalled();
    expect(harness.prisma.bot.findFirst).not.toHaveBeenCalled();
    expect(harness.prisma.computer.findMany).not.toHaveBeenCalled();
    const writes = harness.updateMany.mock.calls.map(
      ([args]) => (args as { data: Record<string, unknown> }).data,
    );
    expect(writes.some((data) => "localMemoryGb" in data)).toBe(false);
  });

  it.each([
    { first: true, from: "desktop", to: "local-vm" },
    { first: false, from: "local-vm", to: "desktop" },
  ])(
    "refuses to provision when host access switches from $from to $to after the kind check",
    async ({ first }) => {
      // provisionKind() sees the initial setting; provision() dispatch sees the changed one.
      const hostEnabled = vi.fn<() => boolean>().mockReturnValueOnce(first).mockReturnValue(!first);
      const harness = localComputerHarness({ hostAware: { hostEnabled }, stateful: true });

      await expect(runLocalProvision(harness)).rejects.toBeInstanceOf(ComputerBusyError);
      expect(harness.provision).not.toHaveBeenCalled();
      expect(harness.hostProvision).not.toHaveBeenCalled();
      expect(harness.row).toMatchObject({ state: "stopped", localMemoryGb: null });
    },
  );

  it("denies a preflight start on a 16 GB host when the provider uses 8 GB and an active row is unrecorded or 8 GB", async () => {
    const hostMemoryBytes = 16 * 1024 ** 3;
    for (const active of [{ localMemoryGb: null }, { localMemoryGb: 8 }]) {
      const harness = localComputerHarness({
        localSizing: { memoryGb: 8, cpus: 2 },
        activeComputers: [active],
      });
      await expect(
        runLocalProvision(harness, { mode: "reset", hostMemoryBytes }),
      ).rejects.toMatchObject({
        kind: "CONFLICT",
      });
      expect(harness.updateMany).not.toHaveBeenCalled();
      expect(harness.destroy).not.toHaveBeenCalled();
      expect(harness.provision).not.toHaveBeenCalled();
    }
    const roomy = localComputerHarness({ localSizing: { memoryGb: 8, cpus: 2 }, stateful: true });
    await runLocalProvision(roomy, { mode: "reset", hostMemoryBytes });
    expect(roomy.row).toMatchObject({ state: "running", localMemoryGb: 8 });
  });

  it("blocks an unconfigured env-sized 8 GB cold start against active legacy and recorded 8 GB rows on a 16 GB host", async () => {
    for (const active of [{ localMemoryGb: null }, { localMemoryGb: 8 }]) {
      const harness = localComputerHarness({
        localSizing: { memoryGb: 8, cpus: 2 },
        activeComputers: [active],
      });
      await expect(
        runLocalProvision(harness, { hostMemoryBytes: 16 * 1024 ** 3 }),
      ).rejects.toMatchObject({ kind: "CONFLICT" });
      expect(harness.provision).not.toHaveBeenCalled();
      expectMemoryUpdate(harness, "first", "booting", 8);
      expectMemoryUpdate(harness, "last", "stopped", null);
    }
  });

  it("reserves the provider's env-sized memory on a successful unconfigured start and keeps native fallback", async () => {
    const harness = localComputerHarness({ localSizing: { memoryGb: 8, cpus: 2 } });
    await expect(
      runLocalProvision(harness, { hostMemoryBytes: 16 * 1024 ** 3 }),
    ).resolves.toMatchObject({ providerRef: "rakazo-new" });
    expect(harness.provision).toHaveBeenCalledOnce();
    expect(harness.provision.mock.calls[0]?.[0]).not.toHaveProperty("localResources");
    expectMemoryUpdate(harness, "first", "booting", 8);
    expectMemoryUpdate(harness, "last", "running", 8);
  });

  it("rounds fractional local memory reservations up to whole GiB", async () => {
    const harness = localComputerHarness({ localSizing: { memoryGb: 4.2, cpus: 2 } });
    await runLocalProvision(harness, { hostMemoryBytes: 16 * 1024 ** 3 });
    expectMemoryUpdate(harness, "first", "booting", 5);
    expectMemoryUpdate(harness, "last", "running", 5);
  });

  it("records the provider memory snapshot when a live legacy local computer reconnects", async () => {
    const harness = localComputerHarness({
      localSizing: { memoryGb: 8, cpus: 2 },
      row: { state: "running", localMemoryGb: null },
    });
    await expect(
      runLocalProvision(harness, { hostMemoryBytes: 16 * 1024 ** 3 }),
    ).resolves.toMatchObject({ providerRef: "rakazo-new" });
    expectMemoryUpdate(harness, "first", "booting", 8);
    expectMemoryUpdate(harness, "last", "running", 8);
  });

  it("keeps an existing running local guest connected when other active VMs leave no replacement capacity", async () => {
    const harness = localComputerHarness({
      localSizing: { memoryGb: 8, cpus: 2 },
      row: { state: "running", localMemoryGb: 4 },
      activeComputers: [{ localMemoryGb: 8 }],
    });
    await expect(
      runLocalProvision(harness, { hostMemoryBytes: 16 * 1024 ** 3 }),
    ).resolves.toMatchObject({ providerRef: "rakazo-new" });
    expect(harness.provision).toHaveBeenCalledOnce();
    expect(harness.prisma.computer.findMany).not.toHaveBeenCalled();
    expect(harness.stop).not.toHaveBeenCalled();
    expect(harness.destroy).not.toHaveBeenCalled();
    expectMemoryUpdate(harness, "first", "booting", 8);
    expectMemoryUpdate(harness, "last", "running", 4);
  });

  it.each([
    { fresh: true, providerRef: "rakazo-replacement", destroy: true },
    { fresh: true, providerRef: "rakazo-new", destroy: false },
    { fresh: false, providerRef: "rakazo-new", destroy: false },
  ])(
    "after losing a boot claim only removes a distinct new local VM ($providerRef, fresh=$fresh)",
    async ({ fresh, providerRef, destroy }) => {
      const start = Date.UTC(2026, 0, 1);
      const clock = vi.spyOn(Date, "now").mockReturnValue(start);
      const successorStamp = new Date(start + EXECUTION_LEASE_MS + 1_000);
      const ref: ComputerRef = {
        id: "computer-1",
        botId: "bot-1",
        kind: "local-vm",
        providerRef,
        fresh,
      };
      const harness = localComputerHarness({ stateful: true });
      harness.provision.mockImplementation(async () => {
        clock.mockReturnValue(successorStamp.getTime());
        Object.assign(harness.row, { updatedAt: successorStamp, localMemoryGb: 8 });
        return ref;
      });
      try {
        await expect(runLocalProvision(harness)).rejects.toBeInstanceOf(ComputerBusyError);
        expect(harness.sandbox.prepare).not.toHaveBeenCalled();
        expect(harness.stop).not.toHaveBeenCalled();
        if (destroy) expect(harness.destroy).toHaveBeenCalledExactlyOnceWith(ref, rollbackContext);
        else expect(harness.destroy).not.toHaveBeenCalled();
        expect(harness.row).toMatchObject({
          state: "booting",
          updatedAt: successorStamp,
          localMemoryGb: 8,
        });
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("keeps its claim while a slow local VM is created and stops once another start has it", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const created = deferred();
    try {
      const creating = deferred<AbortSignal>();
      const harness = localComputerHarness({ stateful: true });
      harness.provision.mockImplementation(async (_request, ctx: AdapterContext) => {
        creating.resolve(ctx.signal);
        await created.promise;
        ctx.signal.throwIfAborted();
        throw new Error("creation was not cancelled");
      });
      const booting = runLocalProvision(harness);
      const refused = expect(booting).rejects.toBeInstanceOf(ComputerBusyError);
      const signal = await creating.promise;
      await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_MS + 1);
      expect(harness.row.updatedAt.getTime()).toBeGreaterThan(Date.now() - EXECUTION_LEASE_MS);
      expect(signal.aborted).toBe(false);

      const successorStamp = new Date(Date.now() + 1);
      Object.assign(harness.row, { updatedAt: successorStamp });
      await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_MS);
      expect(signal.aborted).toBe(true);
      created.resolve();
      await refused;
      expect(harness.row).toMatchObject({ state: "booting", updatedAt: successorStamp });
    } finally {
      created.resolve();
      vi.useRealTimers();
    }
  });

  it("never reaches the provider once a stalled start has lost its claim", async () => {
    const start = Date.UTC(2026, 0, 1);
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const successorStamp = new Date(start + EXECUTION_LEASE_MS + 1_000);
    const harness = localComputerHarness({ stateful: true });
    // The first signal follows the claim, before anything is provisioned.
    harness.publishSpaceChange.mockImplementationOnce(async () => {
      clock.mockReturnValue(successorStamp.getTime());
      Object.assign(harness.row, { updatedAt: successorStamp });
    });
    try {
      await expect(runLocalProvision(harness)).rejects.toBeInstanceOf(ComputerBusyError);
      expect(harness.provision).not.toHaveBeenCalled();
      expect(harness.row).toMatchObject({ state: "booting", updatedAt: successorStamp });
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps the returned VM and its charge if renewing the claim and cleaning up both fail", async () => {
    const start = Date.UTC(2026, 0, 1);
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const ref: ComputerRef = {
      id: "computer-1",
      botId: "bot-1",
      kind: "local-vm",
      providerRef: "rakazo-replacement",
      fresh: true,
    };
    const renewalError = new Error("database restarting");
    const destroyError = new Error("cleanup failed");
    const harness = localComputerHarness({
      stateful: true,
      localSizing: { memoryGb: 8, cpus: 2 },
    });
    harness.provision.mockImplementation(async () => {
      clock.mockReturnValue(start + EXECUTION_LEASE_MS);
      harness.updateMany.mockRejectedValueOnce(renewalError);
      return ref;
    });
    harness.destroy.mockRejectedValue(destroyError);
    try {
      await expect(runLocalProvision(harness)).rejects.toMatchObject({
        errors: [renewalError, destroyError],
      });
      expect(harness.sandbox.prepare).not.toHaveBeenCalled();
      expect(harness.destroy).toHaveBeenCalledExactlyOnceWith(ref, rollbackContext);
      expect(harness.row).toMatchObject({
        state: "error",
        providerRef: ref.providerRef,
        restorePending: true,
        localMemoryGb: 8,
      });
    } finally {
      clock.mockRestore();
    }
  });

  it.each(["takeover", "renewal failure", "after activation"])(
    "only removes an unpublished local VM if rollback loses ownership (%s)",
    async (stage) => {
      const failure = new Error("setup interrupted");
      const ref: ComputerRef = {
        id: "computer-1",
        botId: "bot-1",
        kind: "local-vm",
        providerRef: "new-vm",
        fresh: true,
      };
      const harness = localComputerHarness({ stateful: true });
      harness.provision.mockResolvedValue(ref);
      if (stage === "after activation") {
        harness.publishSpaceChange.mockResolvedValueOnce(undefined).mockRejectedValueOnce(failure);
      } else {
        vi.mocked(harness.sandbox.prepare!).mockImplementationOnce(async () => {
          if (stage === "takeover") {
            Object.assign(harness.row, {
              state: "running",
              providerRef: "successor",
              localMemoryGb: 8,
            });
          } else {
            harness.updateMany.mockRejectedValueOnce(failure);
          }
          throw failure;
        });
      }
      await expect(runLocalProvision(harness)).rejects.toBe(failure);
      if (stage === "after activation") {
        expect(harness.row).toMatchObject({ state: "running", providerRef: ref.providerRef });
        expect(harness.destroy).not.toHaveBeenCalled();
      } else {
        expect(harness.destroy).toHaveBeenCalledExactlyOnceWith(ref, rollbackContext);
        if (stage === "takeover")
          expect(harness.row).toMatchObject({
            state: "running",
            providerRef: "successor",
            localMemoryGb: 8,
          });
      }
      expect(harness.stop).not.toHaveBeenCalled();
    },
  );

  it("keeps a live local reconnect when auto recovery is off", async () => {
    const harness = localComputerHarness({
      deployment: { memoryGb: 2, cpus: 2, screenTimeoutSeconds: 30, autoRecovery: false },
      row: { state: "running", localMemoryGb: 4 },
      prepare: vi.fn().mockRejectedValue(new SandboxDamagedError()),
    });
    await expect(runLocalProvision(harness)).rejects.toBeInstanceOf(SandboxDamagedError);
    expect(harness.provision).toHaveBeenCalledOnce();
    expect(harness.stop).not.toHaveBeenCalled();
    expect(harness.destroy).not.toHaveBeenCalled();
    expectMemoryUpdate(harness, "last", "running", 4);
    expect(
      harness.updateMany.mock.calls.some(
        ([args]) => (args as { data?: { autoRecoveredAt?: unknown } }).data?.autoRecoveredAt,
      ),
    ).toBe(false);
  });

  it.each(["running", "error"])(
    "never removes a damaged local VM from %s while it holds the only copy",
    async (state) => {
      const harness = localComputerHarness({
        deployment: { memoryGb: 4, cpus: 2, screenTimeoutSeconds: 30, autoRecovery: true },
        row: { state, localMemoryGb: 4, homeRevision: "empty" },
        prepare: vi.fn().mockRejectedValue(new SandboxDamagedError()),
      });
      await expect(runLocalProvision(harness)).rejects.toBeInstanceOf(SandboxDamagedError);
      expect(harness.provision).toHaveBeenCalledOnce();
      expect(harness.stop).not.toHaveBeenCalled();
      expect(harness.destroy).not.toHaveBeenCalled();
      expectMemoryUpdate(harness, "last", state, 4);
    },
  );

  it.each([
    { cause: new SandboxDamagedError(), stopFails: false },
    { cause: new ComputerBusyError(), stopFails: true },
  ])(
    "stops a local VM it restarted, keeping the only copy (stop fails: $stopFails)",
    async ({ cause, stopFails }) => {
      const harness = localComputerHarness({
        row: { state: "error", localMemoryGb: 4, homeRevision: "empty" },
        provision: vi.fn(async () => ({
          id: "computer-1",
          botId: "bot-1",
          kind: "local-vm" as const,
          providerRef: "rakazo-new",
          fresh: false,
          started: true,
          memoryGb: 4,
        })),
        prepare: vi.fn().mockRejectedValue(cause),
      });
      if (stopFails) harness.stop.mockRejectedValue(new Error("still running"));
      await expect(runLocalProvision(harness)).rejects.toThrow();
      expect(harness.stop).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.anything(), {
        keepUnsaved: true,
      });
      expect(harness.destroy).not.toHaveBeenCalled();
      expectMemoryUpdate(harness, "last", "error", stopFails ? 4 : null);
    },
  );

  it("requires recovery and releases memory when the only local copy is gone", async () => {
    const harness = localComputerHarness({
      row: { state: "running", localMemoryGb: 4, homeRevision: "empty" },
      provision: vi
        .fn()
        .mockRejectedValue(Object.assign(new Error("gone"), { name: "SandboxNotFoundError" })),
    });
    await expect(runLocalProvision(harness)).rejects.toBeInstanceOf(ComputerRecoveryRequiredError);
    expect(harness.provision).toHaveBeenCalledWith(
      expect.objectContaining({ resumeOnly: true }),
      expect.anything(),
    );
    expectMemoryUpdate(harness, "last", "error", null);
  });

  it("checks local memory before spending recovery on a damaged live guest", async () => {
    const harness = localComputerHarness({
      deployment: { memoryGb: 8, cpus: 2, screenTimeoutSeconds: 30, autoRecovery: true },
      row: { state: "running", localMemoryGb: 4 },
      activeComputers: [{ localMemoryGb: 8 }],
      prepare: vi.fn().mockRejectedValue(new SandboxDamagedError()),
    });
    await expect(runLocalProvision(harness)).rejects.toMatchObject({ kind: "CONFLICT" });
    expect(harness.provision).toHaveBeenCalledOnce();
    expect(harness.stop).not.toHaveBeenCalled();
    expect(harness.destroy).not.toHaveBeenCalled();
    expectMemoryUpdate(harness, "last", "running", 4);
    expect(
      harness.updateMany.mock.calls.some(
        ([args]) => (args as { data?: { autoRecoveredAt?: unknown } }).data?.autoRecoveredAt,
      ),
    ).toBe(false);
  });

  it("stops and replaces a damaged live local computer after confirming its replacement fits", async () => {
    const existing: ComputerRef = {
      id: "computer-1",
      botId: "bot-1",
      kind: "local-vm",
      providerRef: "rakazo-new",
      fresh: false,
    };
    const replacement: ComputerRef = {
      id: "computer-1",
      botId: "bot-1",
      kind: "local-vm",
      providerRef: "rakazo-replacement",
      fresh: true,
    };
    const harness = localComputerHarness({
      localSizing: { memoryGb: 8, cpus: 2 },
      row: { state: "running", localMemoryGb: 4 },
      activeComputers: [{ localMemoryGb: 4 }],
      provision: vi.fn().mockResolvedValueOnce(existing).mockResolvedValue(replacement),
      prepare: vi
        .fn()
        .mockRejectedValueOnce(new SandboxDamagedError())
        .mockResolvedValue(undefined),
    });
    await expect(
      runLocalProvision(harness, { hostMemoryBytes: 16 * 1024 ** 3 }),
    ).resolves.toMatchObject({ providerRef: "rakazo-replacement" });
    expect(harness.provision).toHaveBeenCalledTimes(2);
    expect(harness.stop).toHaveBeenCalledOnce();
    expect(harness.destroy).not.toHaveBeenCalled();
    expectMemoryUpdate(harness, "last", "running", 8);
  });

  it.each([false, true])(
    "auto recovery is %s for a damaged local computer",
    async (autoRecovery) => {
      const ref: ComputerRef = {
        id: "computer-1",
        botId: "bot-1",
        kind: "local-vm",
        providerRef: "rakazo-new",
        fresh: true,
      };
      const harness = localComputerHarness({
        deployment: { memoryGb: 2, cpus: 2, screenTimeoutSeconds: 30, autoRecovery },
        provision: vi
          .fn()
          .mockResolvedValueOnce(ref)
          .mockResolvedValue({ ...ref, fresh: false }),
        prepare: vi
          .fn()
          .mockRejectedValueOnce(new SandboxDamagedError())
          .mockResolvedValue(undefined),
      });

      if (autoRecovery) {
        await expect(runLocalProvision(harness)).resolves.toMatchObject({
          providerRef: "rakazo-new",
        });
        expect(harness.provision).toHaveBeenCalledTimes(2);
        expect(harness.updateMany).toHaveBeenLastCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ state: "running" }),
          }),
        );
      } else {
        await expect(runLocalProvision(harness)).rejects.toBeInstanceOf(SandboxDamagedError);
        expect(harness.provision).toHaveBeenCalledOnce();
        expect(harness.destroy).toHaveBeenCalledOnce();
        expect(harness.updateMany).toHaveBeenLastCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ state: "quarantined", restorePending: true }),
          }),
        );
        expect(
          harness.updateMany.mock.calls.some(
            ([args]) => (args as { data?: { autoRecoveredAt?: unknown } }).data?.autoRecoveredAt,
          ),
        ).toBe(false);
      }
    },
  );

  it.each([
    { state: "booting", fresh: false, activeMemoryGb: 8 },
    { state: "booting", fresh: true, activeMemoryGb: 2 },
    { state: "error", fresh: false, activeMemoryGb: 8 },
  ])(
    "holds 8 GB while retrying $state and activates $activeMemoryGb GB (fresh=$fresh)",
    async ({ state, fresh, activeMemoryGb }) => {
      const providerRef = fresh ? "replacement" : "rakazo-new";
      const harness = localComputerHarness({
        row: { scope: "team", state, localMemoryGb: 8 },
        provision: vi.fn().mockResolvedValue({
          id: "computer-1",
          botId: "bot-1",
          kind: "local-vm",
          providerRef,
          fresh,
        }),
      });
      await expect(runLocalProvision(harness)).resolves.toMatchObject({ providerRef });
      expectMemoryUpdate(harness, "first", "booting", 8);
      expectMemoryUpdate(harness, "last", "running", activeMemoryGb);
    },
  );

  it.each([true, false])(
    "reclaims a boot without a saved VM reference (cleanup confirmed: %s)",
    async (cleaned) => {
      const harness = localComputerHarness({
        row: { scope: "team", state: "booting", localMemoryGb: 8, providerRef: null },
        provision: vi.fn(async (request: { beforeLocalVmCreate?: () => Promise<void> }) => {
          if (cleaned) await request.beforeLocalVmCreate?.();
          throw new Error("provider offline");
        }),
      });
      await expect(runLocalProvision(harness)).rejects.toThrow("provider offline");
      expectMemoryUpdate(harness, "first", "booting", 8);
      expectMemoryUpdate(harness, "last", "error", cleaned ? null : 8);
    },
  );

  it("records a VM when creation and removal both fail before provision returns", async () => {
    const ref: ComputerRef = {
      id: "new",
      botId: "bot-1",
      kind: "local-vm",
      providerRef: "new",
      fresh: true,
    };
    const error = new SandboxProvisionCleanupError(ref, new Error("not ready"), new Error("busy"));
    const harness = localComputerHarness({
      deployment: { memoryGb: 8, cpus: 2, screenTimeoutSeconds: 30, autoRecovery: true },
      row: { providerRef: null },
      provision: vi.fn().mockRejectedValue(error),
    });
    await expect(runLocalProvision(harness)).rejects.toBe(error);
    expectMemoryUpdate(harness, "last", "error", 8);
    expect(harness.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ providerRef: "new", restorePending: true }),
      }),
    );
    expect(harness.destroy).not.toHaveBeenCalled();
  });

  it("keeps a retained guest charged if the provider cannot answer on retry", async () => {
    const harness = localComputerHarness({
      row: { state: "error", localMemoryGb: 8 },
      provision: vi.fn().mockRejectedValue(new Error("provider offline")),
    });
    await expect(runLocalProvision(harness)).rejects.toThrow("provider offline");
    expectMemoryUpdate(harness, "last", "error", 8);
  });

  it.each([
    { state: "stopped", cleanupFails: false, damaged: false },
    { state: "stopped", cleanupFails: true, damaged: false },
    { state: "stopped", cleanupFails: true, damaged: true },
    { state: "running", cleanupFails: true, damaged: false },
  ])(
    "charges a fresh VM from $state until cleanup succeeds (failed=$cleanupFails, damaged=$damaged)",
    async ({ state, cleanupFails, damaged }) => {
      const setupError = damaged ? new SandboxDamagedError() : new Error("setup failed");
      const destroyError = new Error("cleanup failed");
      const harness = localComputerHarness({
        deployment: { memoryGb: 8, cpus: 2, screenTimeoutSeconds: 30, autoRecovery: false },
        row: { state, localMemoryGb: state === "running" ? 4 : null },
        provision: vi.fn().mockResolvedValue({
          id: "computer-1",
          botId: "bot-1",
          kind: "local-vm",
          providerRef: "replacement",
          fresh: true,
        }),
        prepare: vi.fn().mockRejectedValue(setupError),
        stateful: true,
      });
      if (cleanupFails) harness.destroy.mockRejectedValue(destroyError);
      const result = runLocalProvision(harness);
      if (cleanupFails) {
        await expect(result).rejects.toMatchObject({ errors: [setupError, destroyError] });
        expect(harness.row.providerRef).toBe("replacement");
      } else {
        await expect(result).rejects.toBe(setupError);
      }
      // The stateful write rejects a failure recorded against the pre-renewal stamp.
      expect(harness.row).toMatchObject({
        state: damaged ? "quarantined" : "error",
        localMemoryGb: cleanupFails ? 8 : null,
        restorePending: cleanupFails,
      });
    },
  );

  it("starts a computer in its owner's time zone and language, or the provider's defaults", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-owner-locale-"));
    const ref: ComputerRef = {
      id: "computer-1",
      botId: "bot-1",
      kind: "docker",
      providerRef: "box-1",
    };
    const provisioned = async (findUnique: () => Promise<unknown>) => {
      const prisma = transactional({
        computer: {
          findUniqueOrThrow: vi.fn().mockResolvedValue({
            ...ref,
            userId: "owner-1",
            homeKey: "bot-1",
            scope: "dedicated",
            state: "stopped",
            updatedAt: new Date("2024-01-01T00:00:00.000Z"),
          }),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        computerRun: {
          updateMany: vi.fn().mockResolvedValue({ count: 0 }),
          createMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        user: { findUnique: vi.fn(findUnique) },
      });
      const provision = vi.fn().mockResolvedValue(ref);
      const sandbox = {
        describe: () => ({ id: "docker" }),
        provision,
        prepare: vi.fn().mockResolvedValue(undefined),
      } as unknown as SandboxProvider;
      await provisionComputer(
        {
          prisma,
          sandbox,
          home: {} as AgentHomeStore,
          jobs: jobQueue(),
          events: {} as ThreadEvents,
          dataDir,
        },
        "computer-1",
        context,
      );
      // The computer's owner, not whoever started this run.
      expect(prisma.user.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "owner-1" } }),
      );
      return provision.mock.calls[0]?.[0] as Record<string, unknown>;
    };

    try {
      expect(
        await provisioned(async () => ({ timezone: "Europe/Warsaw", locale: "pt-BR" })),
      ).toMatchObject({ timezone: "Europe/Warsaw", language: "pt-BR" });
      for (const owner of [
        async () => ({ timezone: null, locale: null }),
        async () => null,
        async () => {
          throw new Error("database unavailable");
        },
      ]) {
        const request = await provisioned(owner);
        expect(request).not.toHaveProperty("timezone");
        expect(request).not.toHaveProperty("language");
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("stops a provider when archive invalidates its boot claim", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-provision-race-"));
    const stop = vi.fn().mockResolvedValue(undefined);
    const releaseScreen = vi.fn().mockResolvedValue(undefined);
    const updateMany = vi
      .fn()
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 })
      // Activation no longer serves the bot, but the computer still belongs to this boot.
      .mockResolvedValue({ count: 1 });
    const computerRow = {
      id: "computer-1",
      homeKey: "bot-1",
      providerRef: "provider-1",
      kind: "cloud",
      scope: "dedicated",
      state: "stopped",
      controlLeaseId: null,
      updatedAt: new Date("2024-01-01T00:00:00.000Z"),
    };
    const prisma = transactional({
      computer: {
        findUniqueOrThrow: vi.fn(async () => ({ ...computerRow })),
        updateMany: vi.fn(async (args) => {
          const result = await updateMany(args);
          if (result.count === 1) {
            Object.assign(
              computerRow,
              { updatedAt: new Date(computerRow.updatedAt.getTime() + 1) },
              args.data,
            );
          }
          return result;
        }),
      },
    });
    const sandbox = {
      provision: vi.fn().mockResolvedValue({
        id: "provider-1",
        botId: "bot-1",
        kind: "cloud",
        providerRef: "provider-1",
      }),
      prepare: vi.fn().mockResolvedValue(undefined),
      stop,
      releaseScreen,
    } as unknown as SandboxProvider;

    try {
      await expect(
        provisionComputer(
          {
            prisma,
            sandbox,
            home: {} as AgentHomeStore,
            jobs: jobQueue(),
            events: {} as ThreadEvents,
            dataDir,
          },
          "computer-1",
          context,
        ),
      ).rejects.toThrow("Computer is busy");
      expect(releaseScreen).toHaveBeenCalledOnce();
      expect(stop).toHaveBeenCalledOnce();
      expect(prisma.computer.updateMany).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          where: {
            maintenanceId: null,
            id: "computer-1",
            state: "booting",
            updatedAt: expect.any(Date),
            providerRef: "provider-1",
            kind: "cloud",
            AND: [computerServesBot("bot-1")],
          },
        }),
      );
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("does not reclaim abandoned booting when a live foreign lease exists", async () => {
    // Live foreign lease present: Prisma matches the booting reclaim only when the where
    // requires no live leases (heldByNobodyElse(null)). Returning count:0 for any expiresAt
    // filter would ignore a missing expiresAt.gt and a missing NOT for the caller's own lease.
    function matchesLiveLeasePredicate(
      none: { expiresAt?: { gt?: unknown }; NOT?: { runId?: string; fence?: number } } | undefined,
      own?: { runId: string; fence: number },
    ) {
      const gt = none?.expiresAt?.gt;
      if (!(gt instanceof Date)) return false;
      if (!own) return none?.NOT == null;
      return none?.NOT?.runId === own.runId && none?.NOT?.fence === own.fence;
    }

    const updateMany = vi.fn().mockImplementation(
      async (args: {
        where: {
          state?: string;
          updatedAt?: Date;
          executionLeases?: {
            none?: { expiresAt?: { gt?: unknown }; NOT?: { runId?: string; fence?: number } };
          };
        };
      }) => {
        if (args.where.state !== "booting") return { count: 1 };
        const none = args.where.executionLeases?.none;
        // Simulate a live foreign lease: only a correct "no other live lease" predicate fails the claim.
        return { count: matchesLiveLeasePredicate(none) ? 0 : 1 };
      },
    );
    const row = {
      id: "computer-1",
      homeKey: "bot-1",
      providerRef: null,
      kind: "cloud",
      scope: "dedicated",
      state: "booting",
      controlLeaseId: null,
      updatedAt: new Date("2024-01-01T00:00:00.000Z"),
    };
    const prisma = transactional({
      computer: {
        findUniqueOrThrow: vi.fn(async () => ({ ...row })),
        updateMany,
      },
      run: {
        findFirst: vi.fn(async () => null),
      },
    });
    const deps = {
      prisma,
      sandbox: {} as SandboxProvider,
      home: {} as AgentHomeStore,
      jobs: jobQueue(),
      events: {} as ThreadEvents,
    };

    const setTimeoutReal = globalThis.setTimeout;
    vi.stubGlobal("setTimeout", ((fn: (...args: never[]) => void, _ms?: number, ...args: never[]) =>
      setTimeoutReal(fn, 0, ...args)) as unknown as typeof setTimeout);
    try {
      await expect(provisionComputer(deps, "computer-1", context)).rejects.toBeInstanceOf(
        ComputerBusyError,
      );
    } finally {
      vi.unstubAllGlobals();
    }
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          state: "booting",
          updatedAt: row.updatedAt,
          executionLeases: { none: { expiresAt: { gt: expect.any(Date) } } },
        }),
      }),
    );

    updateMany.mockClear();
    updateMany.mockImplementation(
      async (args: {
        where: {
          state?: string;
          executionLeases?: {
            none?: { expiresAt?: { gt?: unknown }; NOT?: { runId?: string; fence?: number } };
          };
        };
      }) => {
        if (args.where.state !== "booting") return { count: 1 };
        const none = args.where.executionLeases?.none;
        return {
          count: matchesLiveLeasePredicate(none, { runId: "run-1", fence: 3 }) ? 0 : 1,
        };
      },
    );
    const setTimeoutReal2 = globalThis.setTimeout;
    vi.stubGlobal("setTimeout", ((fn: (...args: never[]) => void, _ms?: number, ...args: never[]) =>
      setTimeoutReal2(fn, 0, ...args)) as unknown as typeof setTimeout);
    try {
      await expect(
        provisionComputer(deps, "computer-1", {
          ...context,
          screenLeaseId: "run-1:3",
        }),
      ).rejects.toBeInstanceOf(ComputerBusyError);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          state: "booting",
          updatedAt: row.updatedAt,
          executionLeases: {
            none: {
              expiresAt: { gt: expect.any(Date) },
              NOT: { runId: "run-1", fence: 3 },
            },
          },
        }),
      }),
    );
  });

  it("retains a charge during interrupted suspension without a saved VM reference", async () => {
    const harness = localComputerHarness({
      row: { scope: "team", state: "suspending", localMemoryGb: 8, providerRef: null },
      provision: vi.fn().mockRejectedValue(new Error("provider offline")),
    });
    const setTimeoutReal = globalThis.setTimeout;
    vi.stubGlobal("setTimeout", ((fn: (...args: never[]) => void, _ms?: number, ...args: never[]) =>
      setTimeoutReal(fn, 0, ...args)) as unknown as typeof setTimeout);
    try {
      await expect(runLocalProvision(harness)).rejects.toThrow("provider offline");
      expectMemoryUpdate(harness, "first", "booting", 8);
      expectMemoryUpdate(harness, "last", "error", 8);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reclaims a stale suspending computer after the wait times out", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-stale-suspend-reclaim-"));
    const observed = new Date("2024-01-01T00:00:00.000Z");
    const row = {
      id: "computer-1",
      homeKey: "bot-1",
      providerRef: null as string | null,
      kind: "cloud",
      scope: "dedicated",
      state: "suspending",
      controlLeaseId: null,
      updatedAt: observed,
    };
    const updateMany = vi.fn(
      async ({
        where,
        data,
      }: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      }) => {
        const matches = ["id", "state", "providerRef", "kind", "updatedAt"].every(
          (key) => !(key in where) || where[key] === row[key as keyof typeof row],
        );
        if (!matches) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    );
    const prisma = transactional({
      computer: {
        findUniqueOrThrow: vi.fn(async () => ({ ...row })),
        updateMany,
      },
      run: {
        findFirst: vi.fn(async () => null),
      },
    });
    const sandbox = new FakeSandboxProvider();
    const setTimeoutReal = globalThis.setTimeout;
    vi.stubGlobal("setTimeout", ((fn: (...args: never[]) => void, _ms?: number, ...args: never[]) =>
      setTimeoutReal(fn, 0, ...args)) as unknown as typeof setTimeout);

    try {
      await provisionComputer(
        {
          prisma,
          sandbox,
          home: new LocalAgentHomeStore(dataDir),
          jobs: jobQueue(),
          events: {} as ThreadEvents,
          dataDir,
        },
        "computer-1",
        context,
      );
      const claim = updateMany.mock.calls[0]?.[0] as {
        where: { state?: string; updatedAt?: Date };
      };
      expect(claim.where.state).toBe("suspending");
      expect(claim.where.updatedAt).toEqual(observed);
      expect(row.state).toBe("running");
    } finally {
      vi.unstubAllGlobals();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("does not reclaim a suspending claim that ages past the TTL during the wait", async () => {
    const nowMs = Date.parse("2024-06-01T12:00:00.000Z");
    const ttlMs = 5 * 60_000;
    const updateMany = vi.fn();
    const prisma = transactional({
      computer: {
        findUniqueOrThrow: vi.fn(async () => ({
          id: "computer-1",
          homeKey: "bot-1",
          providerRef: null,
          kind: "cloud",
          scope: "dedicated",
          state: "suspending",
          controlLeaseId: null,
          updatedAt: new Date(nowMs - ttlMs + 1),
        })),
        updateMany,
      },
      run: {
        findFirst: vi.fn(async () => null),
      },
    });
    // First Date.now() is the first-observation stale check (still live). Later calls sit
    // past the TTL so a post-wait re-check would wrongly reclaim an in-flight suspend.
    const now = vi
      .spyOn(Date, "now")
      .mockReturnValueOnce(nowMs)
      .mockReturnValue(nowMs + 2);
    const setTimeoutReal = globalThis.setTimeout;
    vi.stubGlobal("setTimeout", ((fn: (...args: never[]) => void, _ms?: number, ...args: never[]) =>
      setTimeoutReal(fn, 0, ...args)) as unknown as typeof setTimeout);

    try {
      await expect(
        provisionComputer(
          {
            prisma,
            sandbox: {} as SandboxProvider,
            home: {} as AgentHomeStore,
            jobs: jobQueue(),
            events: {} as ThreadEvents,
          },
          "computer-1",
          context,
        ),
      ).rejects.toBeInstanceOf(ComputerBusyError);
      expect(updateMany).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("waits for a sleep a run turned back and reuses the computer without a restart", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-suspend-turned-back-"));
    const sandbox = new FakeSandboxProvider();
    const ref = await sandbox.provision({ botId: "bot-1", homePath: dataDir }, context);
    const row = {
      id: "computer-1",
      spaceId: "workspace-1",
      userId: "user-1",
      homeKey: "bot-1",
      providerRef: ref.providerRef as string | null,
      kind: "fake",
      scope: "dedicated",
      state: "suspending",
      screenGeneration: 3,
      maintenanceId: null,
      controlLeaseId: null,
      runningSince: new Date(),
      updatedAt: new Date(),
    };
    let reads = 0;
    const updateMany = vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
      Object.assign(row, data);
      return { count: 1 };
    });
    const prisma = transactional({
      computer: {
        findUniqueOrThrow: vi.fn(async () => {
          reads += 1;
          // The idle check saw the run's lease after its checkpoint and kept the computer.
          if (reads === 3) Object.assign(row, { state: "running", updatedAt: new Date() });
          return { ...row };
        }),
        updateMany,
      },
      computerRun: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        createMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
    });
    const provision = vi.spyOn(sandbox, "provision");
    const setTimeoutReal = globalThis.setTimeout;
    vi.stubGlobal("setTimeout", ((fn: (...args: never[]) => void, _ms?: number, ...args: never[]) =>
      setTimeoutReal(fn, 0, ...args)) as unknown as typeof setTimeout);

    try {
      await provisionComputer(
        {
          prisma,
          sandbox,
          home: new LocalAgentHomeStore(dataDir),
          jobs: jobQueue(),
          events: {} as ThreadEvents,
          dataDir,
        },
        "computer-1",
        context,
      );
      expect(provision).not.toHaveBeenCalled();
      expect(updateMany).toHaveBeenCalledOnce();
      expect(updateMany.mock.calls[0]?.[0]).toMatchObject({ where: { state: "running" } });
    } finally {
      vi.unstubAllGlobals();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("waits out a teammate's save that writes to the computer while it holds it", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-suspend-save-writes-"));
    const sandbox = new FakeSandboxProvider();
    const ref = await sandbox.provision({ botId: "bot-1", homePath: dataDir }, context);
    const claimedAt = new Date();
    const row = {
      id: "computer-1",
      spaceId: "workspace-1",
      userId: "user-1",
      homeKey: "bot-1",
      providerRef: ref.providerRef as string | null,
      kind: "fake",
      scope: "team",
      state: "suspending",
      screenGeneration: 3,
      maintenanceId: null,
      controlLeaseId: null,
      runningSince: new Date(),
      updatedAt: claimedAt,
    };
    let reads = 0;
    const updateMany = vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
      Object.assign(row, data);
      return { count: 1 };
    });
    const prisma = transactional({
      computer: {
        findUniqueOrThrow: vi.fn(async () => {
          reads += 1;
          // The save records its revision, then gives the computer back well after a boot wait.
          if (reads === 2) row.updatedAt = new Date(claimedAt.getTime() + 1_000);
          if (reads === 60) Object.assign(row, { state: "running", updatedAt: new Date() });
          return { ...row };
        }),
        updateMany,
      },
      computerRun: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        createMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
    });
    const provision = vi.spyOn(sandbox, "provision");
    const setTimeoutReal = globalThis.setTimeout;
    vi.stubGlobal("setTimeout", ((fn: (...args: never[]) => void, _ms?: number, ...args: never[]) =>
      setTimeoutReal(fn, 0, ...args)) as unknown as typeof setTimeout);

    try {
      await provisionComputer(
        {
          prisma,
          sandbox,
          home: new LocalAgentHomeStore(dataDir),
          jobs: jobQueue(),
          events: {} as ThreadEvents,
          dataDir,
        },
        "computer-1",
        context,
      );
      expect(provision).not.toHaveBeenCalled();
      expect(updateMany.mock.calls[0]?.[0]).toMatchObject({ where: { state: "running" } });
    } finally {
      vi.unstubAllGlobals();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("rejects booting discovered only after waiting on suspending", async () => {
    const updateMany = vi.fn();
    const rowSuspending = {
      id: "computer-1",
      homeKey: "bot-1",
      providerRef: null as string | null,
      kind: "cloud",
      scope: "dedicated",
      state: "suspending",
      controlLeaseId: null,
      updatedAt: new Date("2024-01-01T00:00:00.000Z"),
    };
    const rowBooting = {
      ...rowSuspending,
      state: "booting",
      updatedAt: new Date("2024-01-01T00:00:01.000Z"),
    };
    let reads = 0;
    const prisma = transactional({
      computer: {
        findUniqueOrThrow: vi.fn(async () => {
          reads += 1;
          // First read is suspending; wait loop then observes another caller's booting claim.
          return reads === 1 ? { ...rowSuspending } : { ...rowBooting };
        }),
        updateMany,
      },
    });
    const deps = {
      prisma,
      sandbox: {} as SandboxProvider,
      home: {} as AgentHomeStore,
      jobs: jobQueue(),
      events: {} as ThreadEvents,
    };
    const setTimeoutReal = globalThis.setTimeout;
    vi.stubGlobal("setTimeout", ((fn: (...args: never[]) => void, _ms?: number, ...args: never[]) =>
      setTimeoutReal(fn, 0, ...args)) as unknown as typeof setTimeout);
    try {
      await expect(provisionComputer(deps, "computer-1", context)).rejects.toBeInstanceOf(
        ComputerBusyError,
      );
      expect(updateMany).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not adopt a concurrent reclaim stamp after claiming", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-claim-stamp-race-"));
    const row = {
      id: "computer-1",
      homeKey: "bot-1",
      providerRef: null as string | null,
      kind: "cloud",
      scope: "dedicated",
      state: "stopped",
      controlLeaseId: null,
      updatedAt: new Date("2024-01-01T00:00:00.000Z"),
    };
    const updateMany = vi.fn(
      async ({
        where,
        data,
      }: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      }) => {
        const matches = ["id", "state", "providerRef", "kind", "updatedAt"].every(
          (key) => !(key in where) || where[key] === row[key as keyof typeof row],
        );
        if (!matches) return { count: 0 };
        Object.assign(row, { updatedAt: new Date(row.updatedAt.getTime() + 1) }, data);
        return { count: 1 };
      },
    );
    const findUniqueOrThrow = vi.fn(async () => ({ ...row }));
    const prisma = transactional({
      computer: { findUniqueOrThrow, updateMany },
    });
    const sandbox = new FakeSandboxProvider();

    try {
      await provisionComputer(
        {
          prisma,
          sandbox,
          home: new LocalAgentHomeStore(dataDir),
          jobs: jobQueue(),
          events: {} as ThreadEvents,
          dataDir,
        },
        "computer-1",
        context,
      );
      const claimData = updateMany.mock.calls[0]?.[0]?.data as { updatedAt?: Date };
      const activationWhere = updateMany.mock.calls[1]?.[0]?.where as { updatedAt?: Date };
      expect(claimData.updatedAt).toBeInstanceOf(Date);
      expect(activationWhere.updatedAt).toEqual(claimData.updatedAt);
      // Stamp must come from the claim write, not a follow-up read that a concurrent reclaim could win.
      expect(findUniqueOrThrow).toHaveBeenCalledTimes(1);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("advances the claim stamp past the observed updatedAt when the clock does not move", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-claim-stamp-skew-"));
    const observed = new Date("2024-01-01T00:00:00.000Z");
    const row = {
      id: "computer-1",
      homeKey: "bot-1",
      providerRef: null as string | null,
      kind: "cloud",
      scope: "dedicated",
      state: "booting",
      controlLeaseId: null,
      updatedAt: observed,
    };
    const updateMany = vi.fn(
      async ({
        where,
        data,
      }: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      }) => {
        const matches = ["id", "state", "providerRef", "kind", "updatedAt"].every(
          (key) => !(key in where) || where[key] === row[key as keyof typeof row],
        );
        if (!matches) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    );
    const prisma = transactional({
      computer: {
        findUniqueOrThrow: vi.fn(async () => ({ ...row })),
        updateMany,
      },
      executionLease: {
        findFirst: vi.fn(async () => null),
      },
      run: {
        findFirst: vi.fn(async () => null),
      },
    });
    const sandbox = new FakeSandboxProvider();
    // First Date.now() is the stale-claim check (must see the stamp older than an
    // execution-lease TTL); later calls freeze at the observed ms so the claim stamp
    // still advances by +1.
    const now = vi
      .spyOn(Date, "now")
      .mockReturnValueOnce(observed.getTime() + 5 * 60_000)
      .mockReturnValue(observed.getTime());
    const setTimeoutReal = globalThis.setTimeout;
    vi.stubGlobal("setTimeout", ((fn: (...args: never[]) => void, _ms?: number, ...args: never[]) =>
      setTimeoutReal(fn, 0, ...args)) as unknown as typeof setTimeout);

    try {
      await provisionComputer(
        {
          prisma,
          sandbox,
          home: new LocalAgentHomeStore(dataDir),
          jobs: jobQueue(),
          events: {} as ThreadEvents,
          dataDir,
        },
        "computer-1",
        context,
      );
      const claim = updateMany.mock.calls[0]?.[0] as {
        where: { updatedAt?: Date };
        data: { updatedAt?: Date };
      };
      const activationWhere = updateMany.mock.calls[1]?.[0]?.where as { updatedAt?: Date };
      expect(claim.where.updatedAt).toEqual(observed);
      expect(claim.data.updatedAt?.getTime()).toBe(observed.getTime() + 1);
      expect(activationWhere.updatedAt).toEqual(claim.data.updatedAt);
      expect(row.state).toBe("running");
    } finally {
      now.mockRestore();
      vi.unstubAllGlobals();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("does not reclaim a fresh booting claim without waiting", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-fresh-boot-claim-"));
    const nowMs = Date.parse("2024-06-01T12:00:00.000Z");
    const row = {
      id: "computer-1",
      homeKey: "bot-1",
      providerRef: null as string | null,
      kind: "cloud",
      scope: "dedicated",
      state: "booting",
      controlLeaseId: null,
      // Claim stamp is "now" — still inside the boot-wait window, so not abandoned.
      updatedAt: new Date(nowMs),
    };
    const updateMany = vi.fn();
    const findUniqueOrThrow = vi.fn(async () => ({ ...row }));
    const prisma = transactional({
      computer: {
        findUniqueOrThrow,
        updateMany,
      },
      executionLease: {
        findFirst: vi.fn(async () => null),
      },
      run: {
        findFirst: vi.fn(async () => null),
      },
    });
    const sandbox = new FakeSandboxProvider();
    const now = vi.spyOn(Date, "now").mockReturnValue(nowMs);

    try {
      await expect(
        provisionComputer(
          {
            prisma,
            sandbox,
            home: new LocalAgentHomeStore(dataDir),
            jobs: jobQueue(),
            events: {} as ThreadEvents,
            dataDir,
          },
          "computer-1",
          context,
        ),
      ).rejects.toBeInstanceOf(ComputerBusyError);
      expect(updateMany).not.toHaveBeenCalled();
      // Fail fast before the boot-wait poll — only the initial read, no wait loop.
      expect(findUniqueOrThrow).toHaveBeenCalledTimes(1);
      expect(row.state).toBe("booting");
    } finally {
      now.mockRestore();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("does not reclaim a stale booting claim while another run still holds a live worker lease", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-stale-boot-live-run-"));
    const row = {
      id: "computer-1",
      homeKey: "bot-1",
      providerRef: null as string | null,
      kind: "cloud",
      scope: "dedicated",
      state: "booting",
      controlLeaseId: null,
      // Older than an execution-lease TTL — stamp looks abandoned, but the run is alive.
      updatedAt: new Date("2024-01-01T00:00:00.000Z"),
    };
    const updateMany = vi.fn();
    const prisma = transactional({
      computer: {
        findUniqueOrThrow: vi.fn(async () => ({ ...row })),
        updateMany,
      },
      executionLease: {
        findFirst: vi.fn(async () => null),
      },
      run: {
        findFirst: vi.fn(async () => ({ id: "other-run" })),
      },
    });
    const sandbox = new FakeSandboxProvider();
    const setTimeoutReal = globalThis.setTimeout;
    vi.stubGlobal("setTimeout", ((fn: (...args: never[]) => void, _ms?: number, ...args: never[]) =>
      setTimeoutReal(fn, 0, ...args)) as unknown as typeof setTimeout);

    try {
      await expect(
        provisionComputer(
          {
            prisma,
            sandbox,
            home: new LocalAgentHomeStore(dataDir),
            jobs: jobQueue(),
            events: {} as ThreadEvents,
            dataDir,
          },
          "computer-1",
          { ...context, runId: "recovering-run" },
        ),
      ).rejects.toBeInstanceOf(ComputerBusyError);
      expect(updateMany).not.toHaveBeenCalled();
      expect(prisma.run.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: { not: "recovering-run" },
            leaseExpiresAt: expect.objectContaining({ gt: expect.any(Date) }),
          }),
        }),
      );
      expect(row.state).toBe("booting");
    } finally {
      vi.unstubAllGlobals();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("activates a boot even if another Team bot takes a lease mid-provision", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-team-lease-mid-boot-"));
    const row = {
      id: "computer-1",
      homeKey: "bot-1",
      providerRef: null as string | null,
      kind: "cloud",
      scope: "team",
      state: "stopped",
      controlLeaseId: null,
      updatedAt: new Date("2024-01-01T00:00:00.000Z"),
    };
    const updateMany = vi.fn(
      async ({
        where,
        data,
      }: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      }) => {
        const matches = ["id", "state", "providerRef", "kind", "updatedAt"].every(
          (key) => !(key in where) || where[key] === row[key as keyof typeof row],
        );
        if (!matches) return { count: 0 };
        Object.assign(row, { updatedAt: new Date(row.updatedAt.getTime() + 1) }, data);
        return { count: 1 };
      },
    );
    const prisma = transactional({
      computer: {
        findUniqueOrThrow: vi.fn(async () => ({ ...row })),
        updateMany,
      },
    });
    const sandbox = new FakeSandboxProvider();
    const destroy = vi.spyOn(sandbox, "destroy");

    try {
      const ref = await provisionComputer(
        {
          prisma,
          sandbox,
          home: new LocalAgentHomeStore(dataDir),
          jobs: jobQueue(),
          events: {} as ThreadEvents,
          dataDir,
        },
        "computer-1",
        { ...context, screenLeaseId: "run-1:1" },
      );
      expect(ref.providerRef).toBeTruthy();
      expect(row.state).toBe("running");
      // Activation must not require "no other live lease" — a concurrent Team lease mid-boot
      // would otherwise block activation and the failure write, wedging the row in "booting".
      expect(updateMany).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          where: expect.not.objectContaining({
            executionLeases: expect.anything(),
          }),
        }),
      );
      expect(destroy).not.toHaveBeenCalled();
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it.each([
    "confirmed",
    "transient",
    "unknown",
    "refused",
    "cancelled while unreachable",
    "cancelled while paused",
    "cancelled while damaged",
  ] as const)(
    "reuses a running Team Computer only when the provider confirms it runs: %s",
    async (status) => {
      const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-team-reuse-"));
      const sandbox = new FakeSandboxProvider();
      const ref = await sandbox.provision({ botId: "team-1", homePath: dataDir }, context);
      const row = {
        id: "computer-1",
        spaceId: "workspace-1",
        userId: "user-1",
        homeKey: "team-1",
        providerRef: ref.providerRef as string | null,
        kind: "fake",
        scope: "team",
        state: "running",
        screenGeneration: 3,
        maintenanceId: null,
        controlLeaseId: null,
        runningSince: new Date("2024-01-01T00:00:00.000Z"),
        updatedAt: new Date("2024-01-01T00:00:00.000Z"),
      };
      const states: string[] = [];
      const updateMany = vi.fn(
        async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          const matches = Object.entries(where).every(
            ([key, value]) => !(key in row) || row[key as keyof typeof row] === value,
          );
          if (!matches) return { count: 0 };
          // The database trigger revokes screens on every state change except booting -> running.
          if (
            typeof data.state === "string" &&
            data.state !== row.state &&
            !(row.state === "booting" && data.state === "running")
          )
            row.screenGeneration++;
          Object.assign(row, data);
          states.push(row.state);
          return { count: 1 };
        },
      );
      const prisma = transactional({
        computer: { findUniqueOrThrow: vi.fn(async () => ({ ...row })), updateMany },
        computerRun: {
          updateMany: vi.fn().mockResolvedValue({ count: 0 }),
          createMany: vi.fn().mockResolvedValue({ count: 0 }),
        },
      });
      const provision = vi.spyOn(sandbox, "provision");
      const prepare = vi.spyOn(sandbox, "prepare");
      const isRunning = vi.spyOn(sandbox, "isRunning");
      if (status === "transient")
        isRunning.mockRejectedValueOnce(new Error("503 Service Unavailable"));
      const abort = new AbortController();
      const checkedAt: number[] = [];
      const cancel = () => abort.abort(new Error("run cancelled"));
      if (status === "unknown" || status === "cancelled while unreachable")
        isRunning.mockImplementation(async () => {
          checkedAt.push(performance.now());
          if (status !== "unknown") cancel();
          throw new Error("503 Service Unavailable");
        });
      // A status read that ignores the signal answers after the run was cancelled.
      if (status === "cancelled while paused")
        isRunning.mockImplementation(async () => {
          cancel();
          await new Promise((resolve) => setTimeout(resolve, 20));
          return false;
        });
      if (status === "cancelled while damaged")
        prepare.mockImplementation(async () => {
          cancel();
          throw new SandboxDamagedError();
        });
      if (status === "refused")
        isRunning.mockRejectedValue(Object.assign(new Error("401 Unauthorized"), { status: 401 }));
      const deps = {
        prisma,
        sandbox,
        home: new LocalAgentHomeStore(dataDir),
        jobs: jobQueue(),
        events: {} as ThreadEvents,
        dataDir,
      };

      try {
        if (status.startsWith("cancelled")) {
          await expect(
            provisionComputer(deps, "computer-1", { ...context, signal: abort.signal }),
          ).rejects.toThrow("run cancelled");
          expect(isRunning).toHaveBeenCalledOnce();
          expect(provision).not.toHaveBeenCalled();
          expect(states).toEqual(status === "cancelled while damaged" ? ["running"] : []);
          expect(row.screenGeneration).toBe(3);
          return;
        }
        await provisionComputer(deps, "computer-1", context);
        if (status === "unknown") {
          expect(checkedAt[1]! - checkedAt[0]!).toBeGreaterThanOrEqual(200);
          expect(checkedAt[2]! - checkedAt[1]!).toBeGreaterThanOrEqual(600);
        }
        if (status === "unknown" || status === "refused") {
          // Like before the check: one reconnect, which revokes screens once, and the run goes on.
          // Asking again only helps when the provider could not answer.
          expect(isRunning).toHaveBeenCalledTimes(status === "unknown" ? 3 : 1);
          expect(provision).toHaveBeenCalledOnce();
          expect(row.state).toBe("running");
          expect(row.screenGeneration).toBe(4);
          return;
        }
        await Promise.all(
          ["bot-1", "bot-2"].map((botId) =>
            provisionComputer(deps, "computer-1", { ...context, botId }),
          ),
        );

        expect(isRunning).toHaveBeenCalledTimes(status === "transient" ? 4 : 3);
        expect(provision).not.toHaveBeenCalled();
        expect(prepare).toHaveBeenCalledTimes(3);
        expect(states).toEqual(["running", "running", "running"]);
        expect(row.screenGeneration).toBe(3);
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }
    },
  );

  it.each([
    { stage: "prepare", rollbackFails: false, providerRef: "provider-2", kind: "e2b" },
    { stage: "restore", rollbackFails: false, providerRef: "provider-2", kind: "e2b" },
    { stage: "record", rollbackFails: false, providerRef: "provider-2", kind: "e2b" },
    { stage: "restore", rollbackFails: true, providerRef: "provider-2", kind: "e2b" },
    { stage: "restore", rollbackFails: true, providerRef: "provider-2", kind: "boat" },
    { stage: "restore", rollbackFails: true, providerRef: "provider-1", kind: "e2b" },
    // A new machine under the stored name: the original is gone, so the computer is marked.
    { stage: "restore", rollbackFails: false, providerRef: "provider-1", kind: "boat" },
    { stage: "prepare", rollbackFails: true, providerRef: "provider-1", kind: "boat" },
    { stage: "mark", rollbackFails: true, providerRef: "provider-1", kind: "boat" },
  ] as const)(
    "handles a failed reconnect $stage (rollbackFails=$rollbackFails, replacement $kind/$providerRef)",
    async ({ stage, rollbackFails, providerRef, kind }) => {
      const sameName = providerRef === "provider-1" && kind === "boat";
      const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-reconnect-rollback-"));
      const failure = new Error(`${stage} failed`);
      const rollbackError = new Error("replacement deletion failed");
      const original = {
        id: "computer-1",
        homeKey: "bot-1",
        providerRef: "provider-1",
        kind: "boat",
        scope: "dedicated",
        state: "running",
        controlLeaseId: null,
        updatedAt: new Date("2024-01-01T00:00:00.000Z"),
      };
      const ref = { id: providerRef, botId: "bot-1", kind, providerRef, fresh: true };
      const prisma = transactional({
        computer: {
          findUniqueOrThrow: vi.fn().mockResolvedValue(original),
          updateMany:
            stage === "record"
              ? vi
                  .fn()
                  .mockResolvedValueOnce({ count: 1 })
                  .mockRejectedValueOnce(failure)
                  .mockResolvedValue({ count: 1 })
              : vi.fn(async ({ data }) => {
                  if (stage === "mark" && data.restorePending && !data.state) throw failure;
                  return { count: 1 };
                }),
        },
      });
      const sandbox = {
        provision: vi.fn().mockResolvedValue(ref),
        prepare: stage === "prepare" ? vi.fn().mockRejectedValue(failure) : vi.fn(),
        importWorkspace: stage === "restore" ? vi.fn().mockRejectedValue(failure) : vi.fn(),
        releaseScreen: vi.fn().mockResolvedValue(undefined),
        destroy: rollbackFails ? vi.fn().mockRejectedValue(rollbackError) : vi.fn(),
        stop: vi.fn(),
      } as unknown as SandboxProvider;

      try {
        const result = provisionComputer(
          {
            prisma,
            sandbox,
            home: new LocalAgentHomeStore(dataDir),
            jobs: jobQueue(),
            events: {} as ThreadEvents,
            dataDir,
          },
          "computer-1",
          context,
        );
        if (rollbackFails) {
          await expect(result).rejects.toMatchObject({ errors: [failure, rollbackError] });
        } else {
          await expect(result).rejects.toBe(failure);
        }
        expect(sandbox.releaseScreen).toHaveBeenCalledExactlyOnceWith(ref, rollbackContext);
        expect(sandbox.destroy).toHaveBeenCalledExactlyOnceWith(ref, rollbackContext);
        expect(sandbox.stop).not.toHaveBeenCalled();
        expect(prisma.computer.updateMany).toHaveBeenLastCalledWith({
          where: {
            maintenanceId: null,
            id: "computer-1",
            state: "booting",
            providerRef: "provider-1",
            kind: "boat",
            updatedAt: expect.any(Date),
          },
          data: {
            ...(sameName ? { state: "error", restorePending: true } : { state: "running" }),
            ...(stage === "restore" ? { restoreRetryAt: expect.any(Date) } : {}),
          },
        });
        const marks = vi
          .mocked(prisma.computer.updateMany)
          .mock.calls.flatMap(([args], index) =>
            args.data.restorePending === true && !args.data.state ? [index] : [],
          );
        if (sameName) {
          // Marked before setup or the restore can fail, and recorded even if that write failed.
          expect(marks).toEqual([1]);
          if (stage !== "mark") {
            const markedAt = vi.mocked(prisma.computer.updateMany).mock.invocationCallOrder[1]!;
            expect(markedAt).toBeLessThan(vi.mocked(sandbox.prepare).mock.invocationCallOrder[0]!);
          }
        } else {
          expect(marks).toEqual([]);
        }
        expect(original).toMatchObject({
          state: "running",
          kind: "boat",
          providerRef: "provider-1",
        });
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }
    },
  );

  it("does not stop a pre-existing computer when reconnect setup fails", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-reconnect-unowned-"));
    const failure = new Error("prepare failed");
    const original = {
      id: "computer-1",
      homeKey: "bot-1",
      providerRef: "provider-1",
      kind: "boat",
      scope: "dedicated",
      state: "running",
      controlLeaseId: null,
      updatedAt: new Date("2024-01-01T00:00:00.000Z"),
    };
    const ref = {
      id: "provider-2",
      botId: "bot-1",
      kind: "e2b" as const,
      providerRef: "provider-2",
      fresh: false,
    };
    const prisma = transactional({
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue(original),
        update: vi.fn(),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    });
    const sandbox = {
      provision: vi.fn().mockResolvedValue(ref),
      prepare: vi.fn().mockRejectedValue(failure),
      importWorkspace: vi.fn(),
      releaseScreen: vi.fn().mockResolvedValue(undefined),
      destroy: vi.fn(),
      stop: vi.fn(),
    } as unknown as SandboxProvider;

    try {
      await expect(
        provisionComputer(
          {
            prisma,
            sandbox,
            home: new LocalAgentHomeStore(dataDir),
            jobs: jobQueue(),
            events: {} as ThreadEvents,
            dataDir,
          },
          "computer-1",
          context,
        ),
      ).rejects.toBe(failure);
      expect(sandbox.stop).not.toHaveBeenCalled();
      expect(sandbox.destroy).not.toHaveBeenCalled();
      expect(prisma.computer.update).not.toHaveBeenCalled();
      expect(prisma.computer.updateMany).toHaveBeenCalledTimes(2);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("marks a new machine under the stored name that automatic recovery creates", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-auto-recover-mark-"));
    const resumed = {
      id: "provider-1",
      botId: "bot-1",
      kind: "boat" as const,
      providerRef: "provider-1",
    };
    const replacement = { ...resumed, fresh: true };
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const prisma = transactional({
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "computer-1",
          homeKey: "bot-1",
          providerRef: "provider-1",
          kind: "boat",
          scope: "dedicated",
          state: "running",
          controlLeaseId: null,
          homeRevisionAt: null,
          autoRecoveredAt: null,
          updatedAt: new Date("2024-01-01T00:00:00.000Z"),
        }),
        updateMany,
      },
    });
    const sandbox = {
      provision: vi.fn().mockResolvedValueOnce(resumed).mockResolvedValueOnce(replacement),
      prepare: vi
        .fn()
        .mockRejectedValueOnce(new SandboxDamagedError())
        .mockRejectedValueOnce(new Error("setup failed")),
      stop: vi.fn(),
      releaseScreen: vi.fn().mockResolvedValue(undefined),
      destroy: vi.fn().mockRejectedValue(new Error("provider deletion failed")),
    } as unknown as SandboxProvider;
    try {
      await expect(
        provisionComputer(
          {
            prisma,
            sandbox,
            home: new LocalAgentHomeStore(dataDir),
            jobs: jobQueue(),
            events: {} as ThreadEvents,
            dataDir,
          },
          "computer-1",
          context,
        ),
      ).rejects.toThrow();
      const markIndex = updateMany.mock.calls.findIndex(
        ([args]) => args.data.restorePending === true,
      );
      expect(markIndex).toBeGreaterThan(-1);
      expect(updateMany.mock.invocationCallOrder[markIndex]).toBeLessThan(
        vi.mocked(sandbox.prepare).mock.invocationCallOrder[1]!,
      );
      // The recovery failed for another reason, so the next start tries again instead of parking it.
      expect(updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ state: "error" }) }),
      );
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("does not restore a new machine under the stored name once the boot claim is lost", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-provision-mark-lost-"));
    const sandbox = new FakeSandboxProvider();
    const ref = {
      ...(await sandbox.provision({ botId: "bot-1", homePath: dataDir }, context)),
      providerRef: "provider-1",
      kind: "boat" as const,
      fresh: true,
    };
    vi.spyOn(sandbox, "provision").mockResolvedValue(ref);
    const importWorkspace = vi.spyOn(sandbox, "importWorkspace");
    const prisma = transactional({
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "computer-1",
          homeKey: "bot-1",
          providerRef: "provider-1",
          kind: "boat",
          scope: "dedicated",
          state: "running",
          controlLeaseId: null,
          updatedAt: new Date("2024-01-01T00:00:00.000Z"),
        }),
        updateMany: vi
          .fn()
          .mockResolvedValueOnce({ count: 1 })
          .mockResolvedValueOnce({ count: 0 })
          .mockResolvedValue({ count: 1 }),
      },
    });
    try {
      await expect(
        provisionComputer(
          {
            prisma,
            sandbox,
            home: new LocalAgentHomeStore(dataDir),
            jobs: jobQueue(),
            events: {} as ThreadEvents,
            dataDir,
          },
          "computer-1",
          context,
        ),
      ).rejects.toBeInstanceOf(ComputerBusyError);
      expect(importWorkspace).not.toHaveBeenCalled();
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it.each([
    { kind: "e2b" as const, providerRef: "provider-2", fresh: true, state: "running" },
    { kind: "boat" as const, providerRef: "provider-2", fresh: false, state: "running" },
    { kind: "e2b" as const, providerRef: "provider-1", fresh: false, state: "running" },
    { kind: "boat" as const, providerRef: "provider-1", fresh: true, state: "running" },
    // Taking over an abandoned boot: the same reference may name a new, empty machine.
    { kind: "kubernetes" as const, providerRef: "provider-1", fresh: false, state: "booting" },
    {
      kind: "kubernetes" as const,
      providerRef: "provider-1",
      fresh: false,
      state: "booting",
      team: true,
    },
  ])(
    "restores saved files before starting $kind/$providerRef (fresh=$fresh) from $state (team=$team)",
    async ({ state, team, ...next }) => {
      const kind = state === "booting" ? next.kind : "boat";
      const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-provision-reconnect-update-"));
      const home = new LocalAgentHomeStore(dataDir);
      const sandbox = new FakeSandboxProvider();
      const ref = {
        ...(await sandbox.provision({ botId: "bot-1", homePath: dataDir }, context)),
        ...next,
      };
      vi.spyOn(sandbox, "provision").mockResolvedValue(ref);
      const prepare = vi.spyOn(sandbox, "prepare");
      const destroy = vi.spyOn(sandbox, "destroy");
      const stop = vi.spyOn(sandbox, "stop");
      const saved = new TextEncoder().encode("saved work");
      const bootContext = team
        ? {
            ...context,
            runId: "recovering-run",
            screenLeaseId: screenLeaseIdForRun(null, "recovering-run", 1),
          }
        : context;
      const prisma = transactional({
        computer: {
          findUniqueOrThrow: vi.fn().mockResolvedValue({
            id: "computer-1",
            homeKey: "bot-1",
            providerRef: "provider-1",
            kind,
            scope: team ? "team" : "dedicated",
            restorePending: team ?? false,
            state,
            controlLeaseId: null,
            updatedAt: new Date("2024-01-01T00:00:00.000Z"),
          }),
          updateMany: vi
            .fn()
            .mockResolvedValueOnce({ count: 1 })
            .mockImplementation(async ({ data }) => {
              // Lease renewals can happen during a restore. Activation must wait.
              if (data.state === "running")
                expect(await sandbox.readFile(ref, "notes/keep.txt", context)).toEqual(saved);
              return { count: 1 };
            }),
        },
        run: { findFirst: vi.fn().mockResolvedValue(team ? { id: "waiting-run" } : null) },
      });

      try {
        await home.writeFile("bot-1", "notes/keep.txt", "saved work", context);
        // A dedicated takeover first waits out the abandoned boot.
        const waitForTakeover = state === "booting" && !team;
        if (waitForTakeover) vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const started = provisionComputer(
          {
            prisma,
            sandbox,
            home,
            jobs: jobQueue(),
            events: {} as ThreadEvents,
            dataDir,
          },
          "computer-1",
          bootContext,
        );
        if (waitForTakeover) {
          // Stop advancing time before the restore starts its lease heartbeat.
          await vi.advanceTimersByTimeAsync(10_000);
          vi.useRealTimers();
        }
        await expect(started).resolves.toEqual({ ...ref, startSize: "standard" });
        if (team) {
          expect(prisma.computer.updateMany).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({
              where: expect.objectContaining({
                restorePending: true,
                executionLeases: {
                  none: {
                    expiresAt: { gt: expect.any(Date) },
                    NOT: { runId: "recovering-run", fence: 1 },
                  },
                },
              }),
            }),
          );
        }
        const activation = {
          state: "running",
          providerRef: next.providerRef,
          kind: next.kind,
          ownConnection: false,
          restorePending: false,
          restoreRetryAt: null,
          awakeUntil: null,
          lastForegroundAt: expect.any(Date),
          runningSince: expect.any(Date),
          ...(next.kind === "boat" && {
            runningSize: "standard",
            runningSizeSince: expect.any(Date),
          }),
        };
        expect(prepare).toHaveBeenCalledWith(ref, bootContext);
        expect(await sandbox.readFile(ref, "notes/keep.txt", context)).toEqual(saved);
        expect(prisma.computer.updateMany).toHaveBeenLastCalledWith({
          where: {
            maintenanceId: null,
            id: "computer-1",
            state: "booting",
            providerRef: "provider-1",
            kind,
            updatedAt: expect.any(Date),
            AND: [computerServesBot("bot-1")],
          },
          // A start that is not a reconnect also settles who controls the screen.
          data: state === "booting" ? expect.objectContaining(activation) : activation,
        });
        // A new machine under the stored name, or a taken-over boot, is marked under the claim.
        const marks = vi
          .mocked(prisma.computer.updateMany)
          .mock.calls.filter(([args]) => args.data.restorePending === true);
        if (
          state === "booting" ||
          (next.fresh && next.providerRef === "provider-1" && next.kind === "boat")
        ) {
          expect(marks).toEqual([
            [
              {
                where: {
                  id: "computer-1",
                  state: "booting",
                  updatedAt: expect.any(Date),
                  providerRef: "provider-1",
                  kind,
                  maintenanceId: null,
                },
                data: { restorePending: true, updatedAt: expect.any(Date) },
              },
            ],
          ]);
          // Before setup, and so before the restore.
          const markIndex = vi
            .mocked(prisma.computer.updateMany)
            .mock.calls.findIndex(([args]) => args.data.restorePending === true);
          expect(
            vi.mocked(prisma.computer.updateMany).mock.invocationCallOrder[markIndex],
          ).toBeLessThan(prepare.mock.invocationCallOrder[0]!);
        } else {
          expect(marks).toEqual([]);
        }
        expect(destroy).not.toHaveBeenCalled();
        expect(stop).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
        await rm(dataDir, { recursive: true, force: true });
      }
    },
  );

  const savedAt = new Date("2024-01-01T00:20:00.000Z");
  const refused = {
    limit: "bytes",
    maxBytes: 100,
    maxFiles: 10,
    generation: 1,
    disk: saveLimitDisk("boat", "provider-1"),
    revision: "revision-1",
    savedAt: savedAt.getTime(),
    diskUsedBytes: 200,
    attemptedAt: savedAt.getTime() + 1,
    retryAt: savedAt.getTime() + 2,
  };
  it.each([
    {
      saved: "a backup followed by a refused save on the same disk",
      homeRevision: "revision-1",
      homeRevisionAt: savedAt,
      expected: savedAt,
      refusal: refused,
      protected: true,
    },
    {
      saved: "a refused save recorded before disk identifiers were available",
      homeRevision: "revision-1",
      homeRevisionAt: savedAt,
      expected: savedAt,
      refusal: { ...refused, disk: undefined },
      protected: true,
    },
    {
      saved: "a refusal on a different disk",
      homeRevision: "revision-1",
      homeRevisionAt: savedAt,
      expected: savedAt,
      refusal: { ...refused, disk: saveLimitDisk("boat", "other") },
    },
    {
      saved: "a successful resave of identical content after a refusal",
      homeRevision: "revision-1",
      homeRevisionAt: new Date(savedAt.getTime() + 3),
      expected: new Date(savedAt.getTime() + 3),
      refusal: refused,
    },
    {
      saved: "a timed save",
      homeRevision: "revision-1",
      homeRevisionAt: savedAt,
      expected: savedAt,
    },
    {
      saved: "a save of unknown age",
      homeRevision: "revision-1",
      homeRevisionAt: null,
      expected: undefined,
    },
    { saved: "no save", homeRevision: "empty", homeRevisionAt: savedAt, expected: undefined },
    {
      saved: "a mounted Kubernetes home",
      homeRevision: "empty",
      homeRevisionAt: null,
      expected: undefined,
      mounted: true,
    },
  ])("tells the provider when the workspace was saved for $saved", async (row) => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-provision-saved-at-"));
    const home = new LocalAgentHomeStore(dataDir);
    const sandbox = new FakeSandboxProvider();
    const ref = await sandbox.provision({ botId: "bot-1", homePath: dataDir }, context);
    const kind = row.mounted ? "kubernetes" : "boat";
    if (row.mounted) Object.assign(sandbox, { hasMountedHome: async () => true });
    const provision = vi
      .spyOn(sandbox, "provision")
      .mockResolvedValue({ ...ref, kind, providerRef: "provider-1", fresh: !!row.mounted });
    const prisma = transactional({
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "computer-1",
          homeKey: "bot-1",
          homeSaveLimit: row.refusal,
          screenGeneration: 2,
          homeRevision: row.homeRevision,
          homeRevisionAt: row.homeRevisionAt,
          providerRef: "provider-1",
          kind,
          scope: "dedicated",
          state: "running",
          controlLeaseId: null,
          updatedAt: new Date("2024-01-01T00:00:00.000Z"),
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    });

    try {
      const start = () =>
        provisionComputer(
          {
            prisma,
            sandbox,
            home,
            jobs: jobQueue(),
            events: {} as ThreadEvents,
            dataDir,
          },
          "computer-1",
          context,
        );
      const resumeOnly = row.homeRevision === "empty" || row.protected;
      if (resumeOnly) {
        provision.mockRejectedValueOnce(sandboxNotFoundError("disk expired"));
        await expect(start()).rejects.toMatchObject({ name: "ComputerRecoveryRequiredError" });
        expect(provision).toHaveBeenCalledOnce();
        expect(prisma.computer.updateMany).not.toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ providerRef: null }) }),
        );
      }
      await start();
      const request = provision.mock.calls[0]?.[0] as
        | { savedAt?: Date; resumeOnly?: boolean }
        | undefined;
      expect(request).toBeDefined();
      expect(request?.savedAt).toEqual(row.expected);
      expect(request?.resumeOnly).toBe(resumeOnly);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it.each([
    { fresh: true, cleanup: "destroy" as const },
    { fresh: false, cleanup: "stop" as const },
  ])("rolls back $cleanup when shared preparation fails", async ({ fresh, cleanup }) => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-prepare-rollback-"));
    const ref = {
      id: "provider-1",
      botId: "bot-1",
      kind: "fake" as const,
      providerRef: "provider-1",
      fresh,
    };
    const stop = vi.fn().mockResolvedValue(undefined);
    const destroy = vi.fn().mockResolvedValue(undefined);
    const releaseScreen = vi.fn().mockResolvedValue(undefined);
    const prepare = vi.fn().mockRejectedValue(new Error("provider preparation failed"));
    const prisma = transactional({
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "computer-1",
          homeKey: "bot-1",
          providerRef: fresh ? null : "provider-1",
          kind: "fake",
          scope: "dedicated",
          state: "stopped",
          controlLeaseId: null,
          updatedAt: new Date("2024-01-01T00:00:00.000Z"),
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    });
    const sandbox = {
      provision: vi.fn().mockResolvedValue(ref),
      prepare,
      stop,
      destroy,
      releaseScreen,
    } as unknown as SandboxProvider;

    try {
      await expect(
        provisionComputer(
          {
            prisma,
            sandbox,
            home: {} as AgentHomeStore,
            jobs: jobQueue(),
            events: {} as ThreadEvents,
            dataDir,
          },
          "computer-1",
          context,
        ),
      ).rejects.toThrow("provider preparation failed");
      expect(prepare).toHaveBeenCalledWith(ref, context);
      expect(releaseScreen).toHaveBeenCalledWith(ref, rollbackContext);
      if (cleanup === "destroy") expect(destroy).toHaveBeenCalledWith(ref, rollbackContext);
      else expect(stop).toHaveBeenCalledWith(ref, rollbackContext, { keepUnsaved: true });
      expect(cleanup === "destroy" ? stop : destroy).not.toHaveBeenCalled();
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("uses a fresh non-aborted signal to destroy a freshly provisioned computer when preparation is cancelled", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-abort-rollback-"));
    const abort = new AbortController();
    const abortedContext = { ...context, signal: abort.signal };
    const ref = {
      id: "provider-1",
      botId: "bot-1",
      kind: "fake" as const,
      providerRef: "provider-1",
      fresh: true,
    };
    const destroy = vi.fn(async (_computer, ctx: AdapterContext) => {
      if (ctx.signal.aborted) throw new Error("aborted signal passed to destroy");
    });
    const prepare = vi.fn(async () => {
      abort.abort();
      throw new Error("cancelled during prepare");
    });
    const prisma = transactional({
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "computer-1",
          homeKey: "bot-1",
          providerRef: null,
          kind: "fake",
          scope: "dedicated",
          state: "stopped",
          controlLeaseId: null,
          updatedAt: new Date("2024-01-01T00:00:00.000Z"),
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    });
    const sandbox = {
      provision: vi.fn().mockResolvedValue(ref),
      prepare,
      stop: vi.fn(),
      destroy,
    } as unknown as SandboxProvider;

    try {
      await expect(
        provisionComputer(
          {
            prisma,
            sandbox,
            home: {} as AgentHomeStore,
            jobs: jobQueue(),
            events: {} as ThreadEvents,
            dataDir,
          },
          "computer-1",
          abortedContext,
        ),
      ).rejects.toThrow("cancelled during prepare");
      expect(destroy).toHaveBeenCalledOnce();
      expect(destroy.mock.calls[0]?.[1].signal.aborted).toBe(false);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("releases the screen when activation fails on a resumed Team computer", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-team-activation-rollback-"));
    const ref = {
      id: "provider-1",
      botId: "team-home",
      kind: "docker" as const,
      providerRef: "provider-1",
      fresh: false,
    };
    const stop = vi.fn().mockResolvedValue(undefined);
    const releaseScreen = vi.fn().mockResolvedValue(undefined);
    const updateMany = vi
      .fn()
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 })
      // Activation no longer serves the bot, but the computer still belongs to this boot.
      .mockResolvedValue({ count: 1 });
    const prisma = transactional({
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "computer-1",
          homeKey: "team-home",
          providerRef: "provider-1",
          kind: "docker",
          scope: "team",
          state: "stopped",
          controlLeaseId: null,
          updatedAt: new Date("2024-01-01T00:00:00.000Z"),
        }),
        updateMany,
      },
    });
    const sandbox = {
      provision: vi.fn().mockResolvedValue(ref),
      prepare: vi.fn().mockResolvedValue(undefined),
      execute: vi.fn(async function* () {
        yield { type: "exit", code: 0 };
      }),
      stop,
      releaseScreen,
    } as unknown as SandboxProvider;

    try {
      await expect(
        provisionComputer(
          {
            prisma,
            sandbox,
            home: {} as AgentHomeStore,
            jobs: jobQueue(),
            events: {} as ThreadEvents,
            dataDir,
          },
          "computer-1",
          context,
        ),
      ).rejects.toThrow("Computer is busy");
      expect(sandbox.execute).toHaveBeenCalled();
      expect(releaseScreen).toHaveBeenCalledWith(ref, rollbackContext);
      expect(stop).toHaveBeenCalledWith(ref, rollbackContext, { keepUnsaved: true });
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it.each([
    { unsafeStop: false, reconnecting: false },
    { unsafeStop: true, reconnecting: false },
    { unsafeStop: true, reconnecting: true },
  ])(
    "retains a fresh provider reference when rollback also fails (unsafe stop=$unsafeStop, reconnecting=$reconnecting)",
    async ({ unsafeStop, reconnecting }) => {
      const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-prepare-rollback-failure-"));
      const prepareError = unsafeStop
        ? new SandboxUnsafeStopError("provider preparation failed", new Error("stop unconfirmed"))
        : new Error("provider preparation failed");
      const rollbackError = new Error("provider deletion failed");
      const ref = {
        id: "new-provider-1",
        botId: "bot-1",
        kind: "e2b" as const,
        providerRef: "new-provider-1",
        fresh: true,
        ownConnection: true,
      };
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const prisma = transactional({
        computer: {
          findUniqueOrThrow: vi.fn().mockResolvedValue({
            id: "computer-1",
            homeKey: "bot-1",
            providerRef: reconnecting ? "old-provider" : null,
            kind: "e2b",
            scope: "dedicated",
            state: reconnecting ? "running" : "stopped",
            controlLeaseId: null,
            updatedAt: new Date("2024-01-01T00:00:00.000Z"),
          }),
          updateMany,
        },
      });
      const sandbox = {
        provision: vi.fn().mockResolvedValue(ref),
        prepare: vi.fn().mockRejectedValue(prepareError),
        destroy: vi.fn().mockRejectedValue(rollbackError),
      } as unknown as SandboxProvider;

      const jobs = jobQueue();

      try {
        const result = provisionComputer(
          {
            prisma,
            sandbox,
            home: {} as AgentHomeStore,
            jobs,
            events: {} as ThreadEvents,
            dataDir,
          },
          "computer-1",
          context,
        );
        await expect(result).rejects.toMatchObject({
          errors: [prepareError, rollbackError],
        });
        // The computer stores the machine it could not delete, so nothing deletes it later.
        expect(jobs.cancelIn).toHaveBeenCalledExactlyOnceWith(
          prisma,
          machineCleanupJobKey("e2b", "new-provider-1"),
        );
        expect(updateMany).toHaveBeenLastCalledWith({
          where: {
            maintenanceId: null,
            id: "computer-1",
            state: "booting",
            providerRef: reconnecting ? "old-provider" : null,
            kind: "e2b",
            updatedAt: expect.any(Date),
          },
          data: {
            state: unsafeStop ? "quarantined" : "error",
            providerRef: "new-provider-1",
            kind: "e2b",
            // Routing reads where the kept machine was made from this row.
            ownConnection: true,
            restorePending: true,
          },
        });
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }
    },
  );

  it("reports only the start failure when the provider is also down for the rollback", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-rollback-outage-"));
    const prepareError = new SandboxUnresponsiveError("provider unreachable");
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const prisma = transactional({
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "computer-1",
          homeKey: "bot-1",
          providerRef: null,
          kind: "e2b",
          scope: "dedicated",
          state: "stopped",
          controlLeaseId: null,
          updatedAt: new Date("2024-01-01T00:00:00.000Z"),
        }),
        updateMany,
      },
    });
    const sandbox = {
      provision: vi.fn().mockResolvedValue({
        id: "new-provider-1",
        botId: "bot-1",
        kind: "e2b",
        providerRef: "new-provider-1",
        fresh: true,
      }),
      prepare: vi.fn().mockRejectedValue(prepareError),
      destroy: vi.fn().mockRejectedValue(new SandboxUnresponsiveError("provider unreachable")),
    } as unknown as SandboxProvider;

    try {
      await expect(
        provisionComputer(
          {
            prisma,
            sandbox,
            home: {} as AgentHomeStore,
            jobs: jobQueue(),
            events: {} as ThreadEvents,
            dataDir,
          },
          "computer-1",
          context,
        ),
      ).rejects.toBe(prepareError);
      expect(updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            state: "error",
            providerRef: "new-provider-1",
            kind: "e2b",
          }),
        }),
      );
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it.each([false, true])(
    "preserves a running computer's files on ordinary reconnect (prepare fails=%s)",
    async (prepareFails) => {
      const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-provision-reconnect-"));
      const ref = {
        id: "provider-1",
        botId: "bot-1",
        kind: "cloud" as const,
        providerRef: "provider-1",
        fresh: false,
      };
      const prepare = prepareFails
        ? vi.fn().mockRejectedValue(new Error("provider preparation failed"))
        : vi.fn().mockResolvedValue(undefined);
      const prisma = transactional({
        computer: {
          findUniqueOrThrow: vi.fn().mockResolvedValue({
            id: "computer-1",
            homeKey: "bot-1",
            providerRef: "provider-1",
            kind: "cloud",
            scope: "dedicated",
            state: "running",
            controlLeaseId: null,
            updatedAt: new Date("2024-01-01T00:00:00.000Z"),
          }),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
          update: vi.fn(),
        },
      });
      const sandbox = {
        provision: vi.fn().mockResolvedValue(ref),
        prepare,
        importWorkspace: vi.fn(),
        destroy: vi.fn(),
        stop: vi.fn(),
      } as unknown as SandboxProvider;

      try {
        const result = provisionComputer(
          {
            prisma,
            sandbox,
            home: {} as AgentHomeStore,
            jobs: jobQueue(),
            events: {} as ThreadEvents,
            dataDir,
          },
          "computer-1",
          context,
        );
        if (prepareFails) {
          await expect(result).rejects.toThrow("provider preparation failed");
        } else {
          await expect(result).resolves.toEqual({ ...ref, startSize: "standard" });
        }
        expect(prepare).toHaveBeenCalledWith(ref, context);
        expect(sandbox.importWorkspace).not.toHaveBeenCalled();
        expect(sandbox.destroy).not.toHaveBeenCalled();
        expect(sandbox.stop).not.toHaveBeenCalled();
        expect(prisma.computer.updateMany).toHaveBeenCalledTimes(2);
        expect(prisma.computer.update).not.toHaveBeenCalled();
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }
    },
  );

  it("restores the workspace and records the new reference when reconnect replaces the sandbox", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-reconnect-replacement-"));
    const ref = {
      id: "provider-2",
      botId: "bot-1",
      kind: "createos" as const,
      providerRef: "provider-2",
      fresh: true,
    };
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const importWorkspace = vi.fn().mockResolvedValue(undefined);
    const exportHome = vi.fn().mockReturnValue((async function* () {})());
    const prisma = transactional({
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "computer-1",
          homeKey: "bot-1",
          providerRef: "provider-1",
          kind: "createos",
          scope: "dedicated",
          state: "running",
          controlLeaseId: null,
          updatedAt: new Date("2024-01-01T00:00:00.000Z"),
        }),
        updateMany,
        update: vi.fn(),
      },
    });
    const sandbox = {
      provision: vi.fn().mockResolvedValue(ref),
      prepare: vi.fn().mockResolvedValue(undefined),
      importWorkspace,
      destroy: vi.fn(),
      stop: vi.fn(),
    } as unknown as SandboxProvider;

    try {
      await expect(
        provisionComputer(
          {
            prisma,
            sandbox,
            home: { exportHome } as unknown as AgentHomeStore,
            jobs: jobQueue(),
            events: {} as ThreadEvents,
            dataDir,
          },
          "computer-1",
          context,
        ),
      ).resolves.toEqual({ ...ref, startSize: "standard" });
      expect(importWorkspace).toHaveBeenCalledTimes(1);
      expect(updateMany).toHaveBeenCalledTimes(2);
      expect(updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            state: "running",
            providerRef: "provider-2",
            kind: "createos",
          }),
        }),
      );
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe("the record of a machine a start created", () => {
  const ref: ComputerRef = {
    id: "machine-1",
    botId: "bot-1",
    kind: "e2b",
    providerRef: "machine-1",
    fresh: true,
  };
  const key = machineCleanupJobKey("e2b", "machine-1");

  /** One stopped computer, and the order of the writes a start makes to it and to the queue. */
  function start(options: { activates?: boolean; prepare?: () => Promise<void> } = {}) {
    const row = {
      id: "computer-1",
      homeKey: "bot-1",
      providerRef: null as string | null,
      kind: "e2b",
      scope: "dedicated",
      state: "stopped",
      controlLeaseId: null,
      updatedAt: new Date("2024-01-01T00:00:00.000Z"),
    };
    const writes: string[] = [];
    let open = false;
    const client = {
      computer: {
        findUniqueOrThrow: vi.fn(async () => ({ ...row })),
        updateMany: vi.fn(async (args: { data: { state?: string; providerRef?: string } }) => {
          const leaves = args.data.state !== undefined && args.data.state !== "booting";
          if (leaves && options.activates === false && args.data.state === "running")
            return { count: 0 };
          if (leaves) writes.push(`${open ? "in" : "outside"} transaction: ${args.data.state}`);
          Object.assign(row, args.data);
          return { count: 1 };
        }),
      },
      computerRun: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        createMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      $transaction: async (work: (tx: unknown) => Promise<unknown>) => {
        open = true;
        try {
          return await work(client);
        } finally {
          open = false;
        }
      },
    };
    const jobs = jobQueue();
    jobs.cancelIn.mockImplementation(async (tx, cancelled) => {
      const inside = open && (tx as unknown) === client;
      writes.push(`${inside ? "in" : "outside"} transaction: cancel ${cancelled}`);
    });
    const sandbox = {
      describe: () => ({ id: "e2b" }),
      provision: vi.fn().mockResolvedValue(ref),
      prepare: vi.fn(options.prepare ?? (async () => undefined)),
      // A new machine is restored from the saved home, which holds nothing here.
      importWorkspace: vi.fn(async (_ref: ComputerRef, files: AsyncIterable<unknown>) => {
        for await (const _file of files);
      }),
      destroy: vi.fn().mockResolvedValue(undefined),
    } as unknown as SandboxProvider;
    const run = async () => {
      const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-machine-record-"));
      try {
        return await provisionComputer(
          {
            prisma: client as unknown as PrismaClient,
            sandbox,
            home: new LocalAgentHomeStore(dataDir),
            jobs,
            events: {} as ThreadEvents,
            dataDir,
          },
          "computer-1",
          context,
        );
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }
    };
    return { row, writes, jobs, sandbox, run };
  }

  it("is dropped in the transaction that stores the machine and leaves booting", async () => {
    const { row, writes, run } = start();

    await expect(run()).resolves.toEqual({ ...ref, startSize: "standard" });

    expect(row).toMatchObject({ state: "running", providerRef: "machine-1" });
    expect(writes).toEqual(["in transaction: running", `in transaction: cancel ${key}`]);
  });

  it("parks a new guest with a partial browser download and transfers cleanup to its record", async () => {
    const { row, writes, sandbox, run } = start();
    vi.mocked(planComputerStart).mockResolvedValueOnce({
      size: "standard",
      trial: false,
      browser: "camouwolf",
    });
    sandbox.stop = vi.fn().mockResolvedValue(undefined);
    sandbox.execute = async function* () {
      yield { type: "exit", code: 124 };
    };
    await expect(run()).rejects.toThrow("Could not set up the computer browser");
    expect(sandbox.stop).toHaveBeenCalledOnce();
    expect(sandbox.destroy).not.toHaveBeenCalled();
    expect(row).toMatchObject({
      state: "error",
      providerRef: ref.providerRef,
      restorePending: true,
    });
    expect(writes).toEqual(["in transaction: error", `in transaction: cancel ${key}`]);
  });

  it("stays when the start fails and deletes the machine itself", async () => {
    const { row, jobs, sandbox, run } = start({
      prepare: () => Promise.reject(new Error("setup failed")),
    });

    await expect(run()).rejects.toThrow("setup failed");

    expect(sandbox.destroy).toHaveBeenCalledExactlyOnceWith(ref, rollbackContext);
    expect(row).toMatchObject({ state: "error", providerRef: null });
    expect(jobs.cancelIn).not.toHaveBeenCalled();
  });

  it("stays when the start lost its claim, so the machine it could not store is still deleted", async () => {
    const { row, jobs, run } = start({ activates: false });

    await expect(run()).rejects.toBeInstanceOf(ComputerBusyError);

    expect(row.providerRef).toBeNull();
    expect(jobs.cancelIn).not.toHaveBeenCalled();
  });
});

describe("Team Computer wake", () => {
  function isFolderListing(request: CommandRequest) {
    return request.argv[0] === "bash" && request.argv.length === 4;
  }

  function wakeHarness(
    state: "stopped" | "running",
    findMany = vi.fn().mockResolvedValue([{ id: "deleted-bot" }]),
    provisioned: Partial<ComputerRef> = {},
    stored: Record<string, unknown> = {},
  ) {
    const ref = {
      id: "sandbox-1",
      botId: "team-workspace-1",
      kind: "e2b" as const,
      providerRef: "sandbox-1",
      fresh: false,
      ...provisioned,
    };
    const execute = vi.fn(async function* (_computer: unknown, request: CommandRequest) {
      // The cleanup first lists what is on the computer.
      if (isFolderListing(request)) yield { type: "stdout" as const, data: "bots/deleted-bot\n" };
      yield { type: "exit" as const, code: 0 };
    });
    const prisma = transactional({
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "computer-1",
          spaceId: "workspace-1",
          homeKey: "team-workspace-1",
          providerRef: "sandbox-1",
          kind: "e2b",
          scope: "team",
          state,
          controlLeaseId: null,
          maintenanceId: null,
          updatedAt: new Date("2024-01-01T00:00:00.000Z"),
          ...stored,
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      computerRun: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        createMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      $executeRaw: vi.fn().mockResolvedValue(0),
      botDeletion: { findMany },
    });
    const sandbox = {
      provision: vi.fn().mockResolvedValue(ref),
      prepare: vi.fn().mockResolvedValue(undefined),
      importWorkspace: vi.fn().mockResolvedValue(undefined),
      execute,
    } as unknown as SandboxProvider;
    return { ref, prisma, sandbox, execute, findMany };
  }

  async function boot(
    harness: ReturnType<typeof wakeHarness>,
    bootContext: AdapterContext = context,
  ) {
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-team-wake-"));
    try {
      return await provisionComputer(
        {
          prisma: harness.prisma,
          sandbox: harness.sandbox,
          home: {
            exportHome: vi.fn().mockReturnValue((async function* () {})()),
          } as unknown as AgentHomeStore,
          jobs: jobQueue(),
          events: { draftRecordingsOfLease: vi.fn() } as unknown as ThreadEvents,
          dataDir,
        },
        "computer-1",
        bootContext,
      );
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }

  it.each([false, true])(
    "renews a running guest only within allowance or on its own connection (own: %s)",
    async (ownConnection) => {
      const { FakeBoatApi, fakeBoatProvider } = await import(
        "../providers/computer/boat/boat-sandbox.test-support.js"
      );
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const api = new FakeBoatApi();
        const { sandbox } = await api.create({ createSandboxRequest: { ttlSeconds: 7200 } });
        const harness = wakeHarness(
          "running",
          undefined,
          {},
          {
            kind: "boat",
            providerRef: sandbox.id,
            ownConnection,
            scope: "dedicated",
            runningSince: new Date(),
          },
        );
        harness.sandbox = fakeBoatProvider(api);
        const start = Date.now();
        vi.setSystemTime(start + 91 * 60_000);
        const usage = spentAllowance(harness);
        if (!ownConnection) {
          await expect(boot(harness)).rejects.toBeInstanceOf(SandboxAllowanceUsedError);
          expect((await api.get({ sandboxId: sandbox.id })).sandbox.archiveAfter).toEqual(
            sandbox.archiveAfter,
          );
          usage.mockResolvedValue([]);
        }
        const ref = await boot(harness);
        expect(ref.ownConnection).toBe(ownConnection);
        vi.setSystemTime(start + 121 * 60_000);
        expect((await api.get({ sandboxId: sandbox.id })).sandbox.state).toBe("ready");
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("does not prepare a guest returned after another Team start has reclaimed it", async () => {
    const harness = wakeHarness("stopped");
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 0, 1));
    vi.mocked(harness.sandbox.provision).mockImplementationOnce(async () => {
      clock.mockReturnValue(Date.UTC(2026, 0, 1) + EXECUTION_LEASE_MS);
      return harness.ref;
    });
    vi.mocked(harness.prisma.computer.updateMany)
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValue({ count: 0 });

    try {
      await expect(boot(harness)).rejects.toBeInstanceOf(ComputerBusyError);
      expect(harness.sandbox.prepare).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it("does not roll back a Team guest after another start takes the boot claim", async () => {
    const harness = wakeHarness("stopped");
    const releaseScreen = vi.fn();
    const stop = vi.fn();
    const destroy = vi.fn();
    Object.assign(harness.sandbox, { releaseScreen, stop, destroy });
    vi.mocked(harness.prisma.computer.updateMany)
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValue({ count: 0 });

    await expect(boot(harness)).rejects.toBeInstanceOf(ComputerBusyError);
    expect(harness.execute).toHaveBeenCalled();
    expect(releaseScreen).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
  });

  it.each(["provision", "rollback", "restore"])(
    "renews a long Team %s and stops if another start takes over",
    async (stage) => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const released = deferred();
      try {
        const harness = wakeHarness("stopped", undefined, { fresh: stage === "restore" });
        const releasing = deferred<AbortSignal>();
        const stop = vi.fn();
        const destroy = vi.fn();
        const pause = async (ctx: AdapterContext) => {
          releasing.resolve(ctx.signal);
          await released.promise;
        };
        Object.assign(harness.sandbox, { stop, destroy });
        if (stage === "provision") {
          vi.mocked(harness.sandbox.provision).mockImplementationOnce(async (_req, ctx) => {
            await pause(ctx);
            return harness.ref;
          });
        } else if (stage === "restore") {
          vi.mocked(harness.sandbox.importWorkspace).mockImplementation((_ref, _source, ctx) =>
            pause(ctx),
          );
        } else {
          harness.sandbox.releaseScreen = (_ref, ctx) => pause(ctx);
          vi.mocked(harness.sandbox.prepare).mockRejectedValue(new Error("setup failed"));
        }
        const writes = vi.mocked(harness.prisma.computer.updateMany);
        const booting = boot(harness);
        const signal = await releasing.promise;
        await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_MS + 1);
        const stamp = writes.mock.calls.at(-1)?.[0].data.updatedAt;
        expect(stamp).toBeInstanceOf(Date);
        expect((stamp as Date).getTime()).toBeGreaterThan(Date.now() - EXECUTION_LEASE_MS);
        expect(signal.aborted).toBe(false);

        writes.mockResolvedValue({ count: 0 });
        await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_MS);
        expect(signal.aborted).toBe(true);
        released.resolve();
        await expect(booting).rejects.toThrow();
        expect(stop).not.toHaveBeenCalled();
        expect(destroy).not.toHaveBeenCalled();
      } finally {
        released.resolve();
        vi.useRealTimers();
      }
    },
  );

  it("serializes boot claim renewals with the provider restore-pending callback", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-provision-claim-"));
    const home = new LocalAgentHomeStore(dataDir);
    const renewalEntered = deferred();
    const releaseRenewal = deferred();
    const markEntered = deferred();
    const releaseMark = deferred();
    const provisionStarted = deferred<() => Promise<void>>();
    const finishProvision = deferred();
    try {
      const harness = wakeHarness(
        "stopped",
        undefined,
        { fresh: false },
        { homeRevisionAt: new Date("2024-01-01T00:00:00.000Z") },
      );
      let storedStamp: Date | undefined;
      let activeWrites = 0;
      let maxConcurrentWrites = 0;
      let renewalPaused = false;
      let markPaused = false;
      vi.mocked(harness.prisma.computer.updateMany).mockImplementation((async ({ where, data }) => {
        activeWrites += 1;
        maxConcurrentWrites = Math.max(maxConcurrentWrites, activeWrites);
        try {
          if (data.state === "booting") {
            storedStamp = data.updatedAt as Date;
            return { count: 1 };
          }
          const matched =
            where?.updatedAt instanceof Date &&
            storedStamp !== undefined &&
            where.updatedAt.getTime() === storedStamp.getTime();
          if (!matched) return { count: 0 };
          if (data.restorePending === true) {
            if (!markPaused) {
              markPaused = true;
              markEntered.resolve();
              await releaseMark.promise;
            }
            return { count: 1 };
          }
          if (data.state === undefined && data.updatedAt instanceof Date) {
            storedStamp = data.updatedAt;
            if (!renewalPaused) {
              renewalPaused = true;
              renewalEntered.resolve();
              await releaseRenewal.promise;
            }
            return { count: 1 };
          }
          return { count: 1 };
        } finally {
          activeWrites -= 1;
        }
      }) as typeof harness.prisma.computer.updateMany);
      vi.mocked(harness.sandbox.provision).mockImplementationOnce(async (request) => {
        provisionStarted.resolve(request.beginWorkspaceRestore!);
        await finishProvision.promise;
        return harness.ref;
      });

      const booting = provisionComputer(
        {
          prisma: harness.prisma,
          sandbox: harness.sandbox,
          home,
          jobs: jobQueue(),
          events: { draftRecordingsOfLease: vi.fn() } as unknown as ThreadEvents,
          dataDir,
        },
        "computer-1",
        context,
      );

      const beginWorkspaceRestore = await provisionStarted.promise;
      expect(beginWorkspaceRestore).toBeTypeOf("function");

      // Trigger a claim renewal, pause it in flight after DB stamp update, then call the callback.
      const firstTick = vi.advanceTimersByTimeAsync(EXECUTION_LEASE_MS / 5);
      await renewalEntered.promise;
      const markingWhileRenewing = beginWorkspaceRestore();
      await Promise.resolve();
      expect(maxConcurrentWrites).toBe(1);
      releaseRenewal.resolve();
      await firstTick;
      await markEntered.promise;

      // While the callback write is in flight, the next renewal tick must wait rather than overlap.
      const secondTick = vi.advanceTimersByTimeAsync(EXECUTION_LEASE_MS / 5);
      await Promise.resolve();
      expect(maxConcurrentWrites).toBe(1);
      releaseMark.resolve();
      await markingWhileRenewing;
      await secondTick;

      finishProvision.resolve();
      await expect(booting).resolves.toEqual({ ...harness.ref, startSize: "standard" });
      expect(maxConcurrentWrites).toBe(1);
    } finally {
      releaseRenewal.resolve();
      releaseMark.resolve();
      finishProvision.resolve();
      vi.useRealTimers();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  function activation(harness: ReturnType<typeof wakeHarness>) {
    const calls = vi.mocked(harness.prisma.computer.updateMany).mock.calls;
    return calls.map(([args]) => args).find((args) => args.data.state === "running")?.data;
  }

  it.each(["boat", "docker"] as const)(
    "only configures an optional browser after opt-in or reset on %s",
    async (kind) => {
      const start = async (hasOptionalBrowser = false) => {
        const harness = wakeHarness("stopped", undefined, { kind }, { kind, hasOptionalBrowser });
        await boot(harness);
        const commands = harness.execute.mock.calls.filter(
          ([, request]) => request.outsideWorkspace,
        );
        return { commands, activated: activation(harness) };
      };
      expect((await start()).commands).toHaveLength(0);
      vi.mocked(planComputerStart).mockResolvedValueOnce({
        size: "standard",
        trial: false,
        browser: "camouwolf",
      });
      const selected = await start();
      expect(selected.commands).toHaveLength(1);
      const reset = await start(true);
      expect(reset.commands).toHaveLength(1);
      expect(reset.commands[0]?.[1].argv).not.toEqual(selected.commands[0]?.[1].argv);
      expect(reset.activated?.hasOptionalBrowser).toBe(false);
    },
  );

  it.each([true, false])(
    "resets the browser when a paused computer resumes under its existing reference (probe failed: %s)",
    async (failed) => {
      const harness = wakeHarness("running", undefined, {}, { hasOptionalBrowser: true });
      harness.sandbox.isRunning = async () => {
        if (failed) throw new Error("unavailable");
        return false;
      };
      harness.sandbox.isStopped = async () => true;
      await boot(harness);
      expect(
        harness.execute.mock.calls.filter(([, request]) => request.outsideWorkspace),
      ).toHaveLength(1);
      expect(activation(harness)?.hasOptionalBrowser).toBe(false);
    },
  );

  it("keeps an existing session when neither browser wake probe can confirm a stop", async () => {
    const harness = wakeHarness("running", undefined, {}, { hasOptionalBrowser: true });
    harness.sandbox.isRunning = harness.sandbox.isStopped = async () => {
      throw new Error("unavailable");
    };
    await boot(harness);
    expect(activation(harness)).toBeDefined();
    expect(harness.execute.mock.calls.some(([, request]) => request.outsideWorkspace)).toBe(false);
  });

  it("retries browser setup after a provider resumed a supposedly running computer", async () => {
    const harness = wakeHarness(
      "running",
      undefined,
      { kind: "boat", started: true },
      { kind: "boat", hasOptionalBrowser: true },
    );
    const stop = vi.fn();
    Object.assign(harness.sandbox, { stop });
    harness.execute.mockImplementation(async function* (_computer, request) {
      yield { type: "exit" as const, code: request.outsideWorkspace ? 124 : 0 };
    });
    await expect(boot(harness)).rejects.toMatchObject({
      cause: expect.objectContaining({ message: expect.stringContaining("timeout") }),
    });
    expect(stop).toHaveBeenCalledExactlyOnceWith(harness.ref, expect.anything(), {
      keepUnsaved: true,
    });
    expect(vi.mocked(harness.prisma.computer.updateMany).mock.calls.at(-1)?.[0].data.state).toBe(
      "error",
    );
  });

  it.each([true, false])(
    "only parks a spent lease after a confirmed rollback (stopped: %s)",
    async (stopped) => {
      const harness = wakeHarness(
        "stopped",
        undefined,
        {},
        {
          controlLeaseId: "parked",
          controlHolder: "none",
          controlBotId: "original-bot",
          controlLeaseExpiresAt: new Date(0),
        },
      );
      const stop = vi.fn();
      if (!stopped) stop.mockRejectedValue(new Error("stop failed"));
      Object.assign(harness.sandbox, {
        setScreenControl: vi.fn().mockRejectedValue(new Error("revoke failed")),
        stop,
      });
      await expect(boot(harness)).rejects.toThrow();
      expect(stop).toHaveBeenCalledOnce();
      const writes = vi.mocked(harness.prisma.computer.updateMany).mock.calls;
      const last = writes.at(-1)?.[0].data;
      expect(last?.state).toBe(stopped ? "stopped" : "error");
      expect(last).not.toHaveProperty("controlLeaseId");
    },
  );

  it("revokes a parked terminal only after resuming the retained guest", async () => {
    const harness = wakeHarness(
      "stopped",
      undefined,
      {},
      {
        controlLeaseId: "parked",
        controlHolder: "none",
        controlBotId: "original-bot",
        controlLeaseExpiresAt: new Date(0),
      },
    );
    const revoke = vi.fn();
    Object.assign(harness.sandbox, { setScreenControl: revoke });
    await boot(harness);
    expect(revoke).toHaveBeenCalledOnce();
    expect(revoke.mock.invocationCallOrder[0]).toBeGreaterThan(
      vi.mocked(harness.sandbox.provision).mock.invocationCallOrder[0]!,
    );
    expect(revoke.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(harness.sandbox.prepare).mock.invocationCallOrder[0]!,
    );
    expect(activation(harness)).toMatchObject({ controlLeaseId: null });
  });

  it.each([true, false])(
    "revokes spent input before using a resumed guest (revocation succeeds: %s)",
    async (succeeds) => {
      const harness = wakeHarness(
        "stopped",
        undefined,
        {},
        {
          controlLeaseId: "old",
          controlBotId: "original-bot",
          controlHolder: "user",
          controlLeaseExpiresAt: new Date(0),
        },
      );
      const row = await harness.prisma.computer.findUniqueOrThrow({ where: { id: "computer-1" } });
      const findUnique = vi.fn().mockResolvedValue(row);
      Object.assign(harness.prisma.computer, { findUnique });
      const revoke = vi.fn().mockRejectedValueOnce(new SandboxPausedError("paused"));
      if (!succeeds) revoke.mockRejectedValue(new Error("revoke failed"));
      Object.assign(harness.sandbox, { setScreenControl: revoke, stop: vi.fn() });
      const start = boot(harness, {
        ...context,
        screenLeaseId: screenLeaseIdForRun(null, "new-start", 2),
      });
      if (succeeds) {
        await start;
        expect(activation(harness)).toMatchObject({ controlLeaseId: null });
      } else {
        await expect(start).rejects.toThrow("revoke failed");
        expect(activation(harness)).toBeUndefined();
        expect(harness.sandbox.prepare).not.toHaveBeenCalled();
      }
      expect(revoke).toHaveBeenCalledTimes(2);
      expect(revoke.mock.calls[1]?.[2]).toMatchObject({
        botId: "original-bot",
        operationId: "computer.control-expire",
      });
      expect(revoke.mock.calls[1]?.[2]).not.toHaveProperty("screenLeaseId");
      expect(revoke.mock.invocationCallOrder[1]).toBeGreaterThan(
        vi.mocked(harness.sandbox.provision).mock.invocationCallOrder[0]!,
      );
    },
  );

  function spentAllowance(harness: ReturnType<typeof wakeHarness>) {
    const usage = vi.fn().mockResolvedValue([{ kind: "e2b", hours: 100 }]);
    Object.assign(harness.prisma, {
      space: { findUnique: vi.fn().mockResolvedValue({ organizationId: "organization-1" }) },
      deploymentSettings: { findUnique: vi.fn().mockResolvedValue({ modelCreditsEnabled: true }) },
      organization: {
        findUnique: vi.fn().mockResolvedValue({
          modelCredits: { mode: "credits" },
          billing: { creditAmountCents: 5000 },
        }),
      },
      computerAllowanceGrant: {
        aggregate: vi.fn().mockResolvedValue({ _sum: { amountCents: null } }),
      },
      $queryRaw: usage,
    });

    return usage;
  }

  it("does not start a billed computer once its organization spent the month's allowance", async () => {
    const harness = wakeHarness("stopped");
    Object.assign(harness.sandbox, { billsWhileRunning: () => true });
    spentAllowance(harness);
    await expect(boot(harness)).rejects.toBeInstanceOf(SandboxAllowanceUsedError);
    expect(harness.prisma.computer.updateMany).not.toHaveBeenCalled();
    expect(harness.sandbox.provision).not.toHaveBeenCalled();
  });

  it("does not start on the deployment's account past the allowance when the owner disconnects mid-start", async () => {
    // The deployment's connection cannot reach the owner's sandbox, so it makes a new one.
    const harness = wakeHarness("stopped", undefined, { fresh: true });
    Object.assign(harness.sandbox, {
      billsWhileRunning: () => true,
      // Checked as the owner's own account, then provisioned after they disconnected.
      ownConnection: vi.fn().mockResolvedValue(true),
      destroy: vi.fn().mockResolvedValue(undefined),
    });
    spentAllowance(harness);
    await expect(boot(harness)).rejects.toBeInstanceOf(SandboxAllowanceUsedError);

    expect(harness.sandbox.provision).toHaveBeenCalledOnce();
    expect(harness.sandbox.destroy).toHaveBeenCalled();
    expect(activation(harness)).toBeUndefined();
  });

  it("starts the computer at the size its plan provides", async () => {
    const harness = wakeHarness("stopped");
    vi.mocked(planComputerStart).mockResolvedValueOnce({ size: "large", trial: false });

    await boot(harness);

    expect(planComputerStart).toHaveBeenLastCalledWith(harness.prisma, expect.any(String));
    expect(harness.sandbox.provision).toHaveBeenCalledOnce();
    expect(vi.mocked(harness.sandbox.provision).mock.calls[0]![0].size).toBe("large");
  });

  it("starts the computer at the size it has when the provider cannot move it", async () => {
    const harness = wakeHarness("stopped");
    vi.mocked(harness.sandbox.provision).mockRejectedValueOnce(
      new SandboxSizeUnavailableError("too_small"),
    );

    await expect(boot(harness)).resolves.toMatchObject({ providerRef: "sandbox-1" });

    const sizes = vi.mocked(harness.sandbox.provision).mock.calls.map(([request]) => request.size);
    expect(sizes).toEqual(["standard", undefined]);
    expect(activation(harness)?.state).toBe("running");
  });

  it("starts the active-lifetime clock when a stopped computer starts", async () => {
    const harness = wakeHarness("stopped", undefined, {}, { runningSince: null });
    const before = Date.now();

    await boot(harness);

    const runningSince = activation(harness)?.runningSince as Date;
    expect(runningSince).toBeInstanceOf(Date);
    expect(runningSince.getTime()).toBeGreaterThanOrEqual(before);
  });

  it("keeps the active-lifetime clock when reconnecting to a running computer", async () => {
    const runningSince = new Date("2024-01-01T00:00:00.000Z");
    const harness = wakeHarness("running", undefined, {}, { runningSince });

    await boot(harness);

    expect(activation(harness)?.runningSince).toEqual(runningSince);
  });

  it("restarts the active-lifetime clock when reconnecting had to start the computer", async () => {
    const harness = wakeHarness(
      "running",
      undefined,
      { started: true },
      { runningSince: new Date("2024-01-01T00:00:00.000Z") },
    );
    const before = Date.now();

    await boot(harness);

    const runningSince = activation(harness)?.runningSince as Date;
    expect(runningSince.getTime()).toBeGreaterThanOrEqual(before);
  });

  it("records a run from the clock's start, closing a missed earlier run as reconciled", async () => {
    const harness = wakeHarness("stopped", undefined, {}, { runningSince: null, userId: "user-1" });

    await boot(harness);

    const startedAt = activation(harness)?.runningSince as Date;
    // Earlier open runs end when last seen running, or at this start when never seen.
    expect(closedRuns(harness)).toEqual([[startedAt, "reconciled", "computer-1", startedAt]]);
    expect(vi.mocked(harness.prisma.computerRun.createMany)).toHaveBeenCalledWith({
      data: [
        {
          computerId: "computer-1",
          spaceId: "workspace-1",
          userId: "user-1",
          kind: "e2b",
          providerRef: "sandbox-1",
          ownConnection: false,
          startedAt,
        },
      ],
      skipDuplicates: true,
    });
  });

  it("records a run on the owner's own provider account as theirs", async () => {
    const harness = wakeHarness("stopped", undefined, { ownConnection: true });

    await boot(harness);

    expect(activation(harness)).toMatchObject({ ownConnection: true });
    expect(vi.mocked(harness.prisma.computerRun.createMany)).toHaveBeenCalledWith(
      expect.objectContaining({ data: [expect.objectContaining({ ownConnection: true })] }),
    );
  });

  it("records the sandbox the provider returned, not the one the computer had before", async () => {
    const harness = wakeHarness(
      "stopped",
      undefined,
      { id: "sandbox-2", providerRef: "sandbox-2" },
      { runningSince: null, userId: "user-1" },
    );

    await boot(harness);

    expect(vi.mocked(harness.prisma.computerRun.createMany)).toHaveBeenCalledWith({
      data: [expect.objectContaining({ providerRef: "sandbox-2" })],
      skipDuplicates: true,
    });
  });

  it("keeps the same run when reconnecting to a computer that stayed up", async () => {
    const runningSince = new Date("2024-01-01T00:00:00.000Z");
    const harness = wakeHarness("running", undefined, {}, { runningSince });

    await boot(harness);

    expect(vi.mocked(harness.prisma.computerRun.createMany)).toHaveBeenCalledWith(
      expect.objectContaining({ data: [expect.objectContaining({ startedAt: runningSince })] }),
    );
    expect(vi.mocked(harness.prisma.computerRun.updateMany)).toHaveBeenCalledWith({
      where: { computerId: "computer-1", startedAt: runningSince, endedAt: null },
      data: { lastSeenAt: expect.any(Date) },
    });
  });

  it("bills a new run at Standard when a sized provider cannot confirm its size", async () => {
    const harness = wakeHarness("stopped", undefined, { kind: "boat" }, { kind: "boat" });

    await boot(harness);

    const startedAt = activation(harness)?.runningSince;
    expect(activation(harness)).toMatchObject({
      runningSize: "standard",
      runningSizeSince: startedAt,
    });
    expect(harness.prisma.computerRun.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: [expect.objectContaining({ startedAt, size: "standard" })] }),
    );
  });

  it("keeps the starting rate and lifetime when reconnecting reports a different size", async () => {
    const runningSince = new Date("2024-01-01T00:00:00.000Z");
    const harness = wakeHarness(
      "running",
      undefined,
      { kind: "boat", size: "large" },
      { kind: "boat", runningSince, runningSize: "standard", runningSizeSince: runningSince },
    );

    await boot(harness);

    expect(activation(harness)?.runningSince).toEqual(runningSince);
    expect(harness.prisma.computerRun.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [expect.objectContaining({ startedAt: runningSince, size: "standard" })],
      }),
    );
  });

  it("hands back a reference that wakes the computer at its planned size", async () => {
    const harness = wakeHarness("stopped");
    vi.mocked(planComputerStart).mockResolvedValueOnce({ size: "large", trial: false });

    await expect(boot(harness)).resolves.toMatchObject({ startSize: "large" });
  });

  it("wakes a reused running computer at its planned size", async () => {
    const harness = wakeHarness("running", undefined, { kind: "boat" }, { kind: "boat" });
    Object.assign(harness.sandbox, { isRunning: vi.fn().mockResolvedValue(true) });
    vi.mocked(planComputerStart).mockResolvedValueOnce({ size: "large", trial: false });

    await expect(boot(harness)).resolves.toMatchObject({
      providerRef: "sandbox-1",
      startSize: "large",
    });
    expect(harness.sandbox.provision).not.toHaveBeenCalled();
  });

  it("ends a run the provider stopped on its own when reconnecting has to start it again", async () => {
    const harness = wakeHarness(
      "running",
      undefined,
      { started: true },
      { runningSince: new Date("2024-01-01T00:00:00.000Z") },
    );

    await boot(harness);

    const startedAt = activation(harness)?.runningSince as Date;
    expect(closedRuns(harness)).toEqual([[startedAt, "gone", "computer-1", startedAt]]);
  });

  it("starts the computer even when the usage write fails", async () => {
    const harness = wakeHarness("stopped");
    vi.mocked(harness.prisma.computerRun.createMany).mockRejectedValueOnce(
      new Error("database unavailable"),
    );

    await expect(boot(harness)).resolves.toEqual({ ...harness.ref, startSize: "standard" });
  });

  it("removes folders of bots deleted while the Team Computer was stopped", async () => {
    const harness = wakeHarness("stopped");

    await expect(boot(harness)).resolves.toEqual({ ...harness.ref, startSize: "standard" });

    expect(harness.findMany).toHaveBeenCalledWith({
      where: { spaceId: "workspace-1" },
      select: { id: true },
    });
    expect(harness.execute).toHaveBeenCalledWith(
      harness.ref,
      {
        argv: ["bash", "-eu", "-c", expect.any(String), "bash", "bots", "deleted-bot"],
        cwd: ".",
      },
      expect.objectContaining({ botId: "bot-1" }),
    );
  });

  it("does not look for deleted bots' folders when reconnecting to a running Team Computer", async () => {
    const harness = wakeHarness("running");

    await expect(boot(harness)).resolves.toEqual({ ...harness.ref, startSize: "standard" });

    expect(harness.findMany).not.toHaveBeenCalled();
  });

  it.each([
    ["started the stopped computer", { started: true }],
    ["replaced the computer", { id: "sandbox-2", providerRef: "sandbox-2", fresh: true }],
  ])(
    "removes deleted bots' folders when a reconnect %s",
    async (_case, provisioned: Partial<ComputerRef>) => {
      const harness = wakeHarness(
        "running",
        vi.fn().mockResolvedValue([{ id: "deleted-bot" }]),
        provisioned,
      );

      await expect(boot(harness)).resolves.toEqual({ ...harness.ref, startSize: "standard" });

      expect(harness.execute).toHaveBeenCalledWith(
        harness.ref,
        {
          argv: ["bash", "-eu", "-c", expect.any(String), "bash", "bots", "deleted-bot"],
          cwd: ".",
        },
        expect.objectContaining({ botId: "bot-1" }),
      );
    },
  );

  it("does not hold the boot past the folder cleanup's time budget", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const cleanupStarted = deferred();
      const harness = wakeHarness("stopped");
      harness.execute.mockImplementation(async function* (_computer, request) {
        if (isFolderListing(request)) {
          cleanupStarted.resolve();
          await new Promise(() => undefined);
        }
        yield { type: "exit" as const, code: 0 };
      });

      const booting = boot(harness);
      await cleanupStarted.promise;
      await vi.advanceTimersByTimeAsync(20_000);

      await expect(booting).resolves.toEqual({ ...harness.ref, startSize: "standard" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("still boots and reports it when the folder cleanup fails", async () => {
    const harness = wakeHarness(
      "stopped",
      vi.fn().mockRejectedValue(new Error("database unavailable")),
    );
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    try {
      await expect(boot(harness)).resolves.toEqual({ ...harness.ref, startSize: "standard" });
    } finally {
      installLogger(createLogger({ service: "test", level: "off", sinks: [] }));
    }

    expect(sink.events).toContainEqual(
      expect.objectContaining({ level: "error", message: "team bot folder cleanup" }),
    );
  });

  it("does not report a folder cleanup the cancelled run cut short", async () => {
    const run = new AbortController();
    const harness = wakeHarness("stopped");
    harness.execute.mockImplementation(async function* (_computer, request) {
      if (isFolderListing(request)) {
        run.abort();
        throw new Error("command aborted");
      }
      yield { type: "exit" as const, code: 0 };
    });
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    try {
      await boot(harness, { ...context, signal: run.signal }).catch(() => undefined);
    } finally {
      installLogger(createLogger({ service: "test", level: "off", sinks: [] }));
    }

    expect(harness.execute).toHaveBeenCalledWith(
      harness.ref,
      expect.objectContaining({ argv: expect.arrayContaining(["bash"]) }),
      expect.anything(),
    );
    expect(sink.events).not.toContainEqual(
      expect.objectContaining({ message: "team bot folder cleanup" }),
    );
  });

  it("still reports an unrelated cleanup failure during a cancelled run", async () => {
    const run = new AbortController();
    const harness = wakeHarness("stopped");
    harness.execute.mockImplementation(async function* (_computer, request) {
      if (isFolderListing(request)) {
        run.abort();
        throw new Error("database unavailable");
      }
      yield { type: "exit" as const, code: 0 };
    });
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    try {
      await boot(harness, { ...context, signal: run.signal }).catch(() => undefined);
    } finally {
      installLogger(createLogger({ service: "test", level: "off", sinks: [] }));
    }

    expect(harness.execute).toHaveBeenCalledWith(
      harness.ref,
      expect.objectContaining({ argv: expect.arrayContaining(["bash"]) }),
      expect.anything(),
    );
    expect(sink.events).toContainEqual(
      expect.objectContaining({ level: "error", message: "team bot folder cleanup" }),
    );
  });
});

describe("computer execution leases", () => {
  it("leaves dedicated serialization to the screen lease", async () => {
    const prisma = leasePrisma({ scope: "dedicated" });

    await expect(
      acquireComputerExecutionLease(prisma.client, {
        workerId: "worker-1",
        runFence: 1,
        computerId: "computer-1",
        runId: "run-1",
        botId: "bot-1",
      }),
    ).resolves.toBeNull();
    expect(prisma.updateManyAndReturn).not.toHaveBeenCalled();
    expect(prisma.create).not.toHaveBeenCalled();
  });

  it.each(["dedicated", "member"] as const)(
    "lets a watch hold a %s computer lease without changing the default acquire",
    async (scope) => {
      const prisma = leasePrisma({ scope });

      await expect(
        acquireComputerExecutionLease(prisma.client, {
          computerId: "computer-1",
          runId: "watch:routine-1",
          botId: "bot-1",
        }),
      ).resolves.toBeNull();
      await expect(
        acquireComputerExecutionLease(prisma.client, {
          computerId: "computer-1",
          runId: "watch:routine-1",
          botId: "bot-1",
          allScopes: true,
        }),
      ).resolves.toEqual({
        computerId: "computer-1",
        botId: "bot-1",
        runId: "watch:routine-1",
        fence: 1,
      });
    },
  );

  it("fences one Team bot's screen and expires only the matching lease", async () => {
    const prisma = leasePrisma({ scope: "team" });
    const lease = await acquireComputerExecutionLease(prisma.client, {
      workerId: "worker-1",
      runFence: 1,
      computerId: "computer-1",
      runId: "run-1",
      botId: "bot-1",
    });

    expect(lease).toEqual({
      computerId: "computer-1",
      botId: "bot-1",
      runId: "run-1",
      fence: 1,
    });
    expect(prisma.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          computerId: "computer-1",
          botId: "bot-1",
          runId: "run-1",
          fence: 1,
        }),
        select: { fence: true },
      }),
    );

    prisma.updateMany.mockClear();
    await expect(renewComputerExecutionLease(prisma.client, lease)).resolves.toBe(true);
    expect(prisma.updateMany).toHaveBeenCalledWith({
      where: {
        computerId: "computer-1",
        botId: "bot-1",
        runId: "run-1",
        fence: 1,
        expiresAt: { gt: expect.any(Date) },
      },
      data: { expiresAt: expect.any(Date) },
    });
    await releaseComputerExecutionLease(prisma.client, lease);
    expect(prisma.updateMany).toHaveBeenLastCalledWith({
      where: {
        computerId: "computer-1",
        botId: "bot-1",
        runId: "run-1",
        fence: 1,
      },
      data: { expiresAt: new Date(0) },
    });
    expect(prisma.deleteMany).not.toHaveBeenCalled();
  });

  it("does not let a late renewal resurrect a released lease", async () => {
    let expiresAt = new Date(Date.now() + 60_000);
    const create = vi.fn();
    const updateManyAndReturn = vi.fn().mockImplementation(async ({ data }) => {
      if (expiresAt >= new Date()) return [];
      expiresAt = data.expiresAt;
      return [{ fence: 2 }];
    });
    const updateMany = vi.fn().mockImplementation(async ({ where, data }) => {
      if (where.expiresAt?.gt && expiresAt <= where.expiresAt.gt) return { count: 0 };
      expiresAt = data.expiresAt;
      return { count: 1 };
    });
    const client = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "run-1" }]),
      run: { update: vi.fn().mockResolvedValue({}) },
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({ scope: "team", state: "running" }),
      },
      computerExecutionLease: { create, updateMany, updateManyAndReturn },
    };
    const prisma = {
      ...client,
      $transaction: vi.fn(async (callback: (tx: typeof client) => unknown) => callback(client)),
    } as unknown as PrismaClient;
    const lease = {
      computerId: "computer-1",
      botId: "bot-1",
      runId: "run-1",
      fence: 1,
    };

    await releaseComputerExecutionLease(prisma, lease);
    await expect(renewComputerExecutionLease(prisma, lease)).resolves.toBe(false);
    expect(expiresAt).toEqual(new Date(0));
    expect(updateMany).toHaveBeenLastCalledWith({
      where: { ...lease, expiresAt: { gt: expect.any(Date) } },
      data: { expiresAt: expect.any(Date) },
    });
    await expect(
      acquireComputerExecutionLease(prisma, {
        workerId: "worker-1",
        runFence: 1,
        computerId: "computer-1",
        botId: "bot-1",
        runId: "run-2",
      }),
    ).resolves.toMatchObject({ runId: "run-2", fence: 2 });
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    ["renewal", renewComputerExecutionLease],
    ["takeover", holdComputerExecutionLeaseForTakeover],
  ] as const)(
    "does not let late %s revive an expired lease during checkpointing",
    async (_, extend) => {
      const now = new Date("2026-01-01T00:00:00Z");
      vi.useFakeTimers();
      vi.setSystemTime(now);
      try {
        let expiresAt = new Date(now.getTime() + 1_000);
        const updateMany = vi.fn().mockImplementation(async ({ where, data }) => {
          if (expiresAt <= where.expiresAt.gt) return { count: 0 };
          expiresAt = data.expiresAt;
          return { count: 1 };
        });
        const prisma = { computerExecutionLease: { updateMany } } as unknown as PrismaClient;
        const lease = { computerId: "computer-1", botId: "bot-1", runId: "run-1", fence: 1 };

        await expect(extend(prisma, lease)).resolves.toBe(true);
        const extendedExpiry = expiresAt;
        vi.setSystemTime(extendedExpiry);
        // The checkpoint claim may now exclude this expired peer. It must stay expired.
        await expect(extend(prisma, lease)).resolves.toBe(false);
        expect(expiresAt).toEqual(extendedExpiry);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("increments the screen fence when the same Team bot starts another run", async () => {
    const prisma = leasePrisma({ scope: "team" });
    const sandbox = new FakeSandboxProvider();
    const computer = await sandbox.provision({ botId: "bot-1", homePath: "/tmp" }, context);
    const first = await acquireComputerExecutionLease(prisma.client, {
      workerId: "worker-1",
      runFence: 1,
      computerId: "computer-1",
      runId: "run-1",
      botId: "bot-1",
    });
    await sandbox.observe(computer, {
      ...context,
      screenLeaseId: screenLeaseIdForRun(first, "run-1"),
    });
    await releaseComputerExecutionLease(prisma.client, first);
    prisma.updateManyAndReturn.mockResolvedValueOnce([{ fence: 2 }]);

    const second = await acquireComputerExecutionLease(prisma.client, {
      workerId: "worker-1",
      runFence: 1,
      computerId: "computer-1",
      runId: "run-2",
      botId: "bot-1",
    });
    expect(second).toEqual({
      computerId: "computer-1",
      botId: "bot-1",
      runId: "run-2",
      fence: 2,
    });
    await expect(
      sandbox.observe(computer, {
        ...context,
        screenLeaseId: screenLeaseIdForRun(second, "run-2"),
      }),
    ).resolves.toMatchObject({ activeWindow: expect.anything() });
    expect(prisma.create).toHaveBeenCalledOnce();
  });

  it("increments the screen fence after clearing a thread with an open screen", async () => {
    const sandbox = new FakeSandboxProvider();
    const computer = await sandbox.provision({ botId: "bot-1", homePath: "/tmp" }, context);
    const lease = {
      computerId: "computer-1",
      botId: "bot-1",
      runId: "run-1",
      fence: 1,
      expiresAt: new Date(Date.now() + 60_000),
    };
    const create = vi.fn().mockRejectedValue(Object.assign(new Error("unique"), { code: "P2002" }));
    const client = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "run-2" }]),
      threadRead: {
        deleteMany: vi.fn(async () => ({ count: 0 })),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      externalEffect: { deleteMany: vi.fn(async () => ({ count: 0 })) },
      thread: {
        findMany: vi.fn(async () => []),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        update: vi
          .fn()
          .mockResolvedValueOnce({ nextMessageSeq: 0, historyCompactionGeneration: 0 })
          .mockResolvedValue({ nextEventSeq: 1 }),
      },
      run: {
        update: vi.fn().mockResolvedValue({}),
        findMany: vi.fn().mockResolvedValue([{ id: "run-1", taskId: "task-1" }]),
        updateManyAndReturn: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
          where.id.in.map((id) => ({ id })),
        ),
      },
      attempt: { updateMany: vi.fn() },
      secret: { deleteMany: vi.fn() },
      computerExecutionLease: {
        updateMany: vi.fn().mockImplementation(async ({ data }) => {
          lease.expiresAt = data.expiresAt;
          return { count: 1 };
        }),
        updateManyAndReturn: vi.fn().mockImplementation(async ({ data }) => {
          if (lease.expiresAt >= new Date()) return [];
          lease.runId = data.runId;
          lease.expiresAt = data.expiresAt;
          lease.fence += data.fence.increment;
          return [{ fence: lease.fence }];
        }),
        create,
      },
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({ scope: "team", state: "running" }),
        updateMany: vi.fn(),
      },
      message: { deleteMany: vi.fn(), findMany: vi.fn(async () => []) },
      artifact: { findMany: vi.fn(async () => []), deleteMany: vi.fn() },
      event: {
        deleteMany: vi.fn(),
        create: vi.fn().mockResolvedValue({
          id: "event-1",
          spaceId: "workspace-1",
          threadId: "thread-1",
          botId: "bot-1",
          seq: 0,
          type: "thread.cleared",
          payload: {},
          runId: null,
          createdAt: new Date(),
        }),
      },
      bot: { update: vi.fn() },
    };
    const prisma = {
      ...client,
      $transaction: vi.fn(async (callback: (tx: typeof client) => unknown) => callback(client)),
    } as unknown as PrismaClient;

    await sandbox.observe(computer, { ...context, screenLeaseId: "run-1:1" });
    await clearThread(prisma, {
      spaceId: "workspace-1",
      threadId: "thread-1",
      botId: "bot-1",
    });
    const next = await acquireComputerExecutionLease(prisma, {
      workerId: "worker-1",
      runFence: 1,
      computerId: "computer-1",
      runId: "run-2",
      botId: "bot-1",
    });

    expect(next).toMatchObject({ runId: "run-2", fence: 2 });
    await expect(
      sandbox.observe(computer, {
        ...context,
        runId: "run-2",
        screenLeaseId: screenLeaseIdForRun(next, "run-2"),
      }),
    ).resolves.toMatchObject({ activeWindow: expect.anything() });
    expect(create).not.toHaveBeenCalled();
  });

  it("lets two Team bots hold leases at the same time", async () => {
    const prisma = leasePrisma({ scope: "team" });

    await expect(
      acquireComputerExecutionLease(prisma.client, {
        workerId: "worker-1",
        runFence: 1,
        computerId: "computer-1",
        runId: "run-1",
        botId: "bot-1",
      }),
    ).resolves.toMatchObject({ botId: "bot-1", runId: "run-1" });
    await expect(
      acquireComputerExecutionLease(prisma.client, {
        workerId: "worker-1",
        runFence: 1,
        computerId: "computer-1",
        runId: "run-2",
        botId: "bot-2",
      }),
    ).resolves.toMatchObject({ botId: "bot-2", runId: "run-2" });
    expect(prisma.create).toHaveBeenCalledTimes(2);
  });

  it("rejects a second run for the same Team bot while its lease is held", async () => {
    const prisma = leasePrisma({ scope: "team", uniqueConflict: true });

    await expect(
      acquireComputerExecutionLease(prisma.client, {
        workerId: "worker-1",
        runFence: 1,
        computerId: "computer-1",
        runId: "run-2",
        botId: "bot-1",
      }),
    ).rejects.toThrow("Computer is busy");
  });

  it("does not reclaim a same-run lease without the current worker claim", async () => {
    const prisma = leasePrisma({ scope: "team", reclaim: true });
    prisma.queryRaw.mockResolvedValueOnce([]);

    await expect(
      acquireComputerExecutionLease(prisma.client, {
        computerId: "computer-1",
        runId: "run-1",
        botId: "bot-1",
        workerId: "worker-old",
        runFence: 1,
      }),
    ).rejects.toBeInstanceOf(ComputerBusyError);
    expect(prisma.updateManyAndReturn).not.toHaveBeenCalled();
    expect(prisma.create).not.toHaveBeenCalled();
  });

  it("reclaims an active same-run lease for the current run owner", async () => {
    const prisma = leasePrisma({ scope: "team", reclaim: true, fence: 8 });

    await acquireComputerExecutionLease(prisma.client, {
      workerId: "worker-1",
      runFence: 1,
      computerId: "computer-1",
      runId: "run-1",
      botId: "bot-1",
    });

    expect(prisma.updateManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [{ expiresAt: { lt: expect.any(Date) } }, { runId: "run-1" }],
        }),
      }),
    );
    expect(prisma.create).not.toHaveBeenCalled();
  });

  it("keeps the screen lease on the run id and fence", () => {
    expect(screenLeaseIdForRun({ runId: "run-1", fence: 8 }, "run-1")).toBe("run-1:8");
    expect(screenLeaseIdForRun(null, "run-1", 0)).toBe("run-1:0");
  });

  it("increments dedicated screen fences and refuses an unowned run", async () => {
    const queryRaw = vi
      .fn()
      .mockResolvedValueOnce([{ id: "bot-1" }])
      .mockResolvedValueOnce([{ id: "computer-1", scope: "dedicated" }])
      .mockResolvedValueOnce([{ id: "run-1" }])
      .mockResolvedValueOnce([{ id: "bot-1" }])
      .mockResolvedValueOnce([{ id: "computer-1", scope: "dedicated" }])
      .mockResolvedValueOnce([{ id: "run-2" }])
      .mockResolvedValueOnce([{ id: "bot-1" }])
      .mockResolvedValueOnce([{ id: "computer-1", scope: "dedicated" }])
      .mockResolvedValueOnce([]);
    const updateManyAndReturn = vi
      .fn()
      .mockResolvedValueOnce([{ fence: 4 }])
      .mockResolvedValueOnce([{ fence: 5 }]);
    const tx = {
      $queryRaw: queryRaw,
      computerExecutionLease: {
        findUnique: vi.fn().mockResolvedValue(null),
        updateManyAndReturn,
        create: vi.fn(),
      },
      run: {
        update: vi.fn().mockResolvedValue({}),
        findFirst: vi.fn().mockResolvedValue(null),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (work: (client: typeof tx) => unknown) => work(tx)),
    } as unknown as PrismaClient;
    const base = {
      computerId: "computer-1",
      botId: "bot-1",
      workerId: "worker-1",
      runFence: 1,
    };

    const first = await acquireDedicatedScreenLeaseFence(prisma, { ...base, runId: "run-1" });
    const second = await acquireDedicatedScreenLeaseFence(prisma, { ...base, runId: "run-2" });
    expect(screenLeaseIdForRun(first, "run-1")).toBe("run-1:4");
    expect(screenLeaseIdForRun(second, "run-2")).toBe("run-2:5");
    expect(updateManyAndReturn).toHaveBeenCalledTimes(2);
    expect(tx.run.findFirst).not.toHaveBeenCalled();

    await expect(
      acquireDedicatedScreenLeaseFence(prisma, { ...base, runId: "run-unowned" }),
    ).rejects.toBeInstanceOf(ComputerBusyError);
    expect(updateManyAndReturn).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])(
    "dedicated screen acquisition respects lease expiry (live=%s)",
    async (live) => {
      const now = new Date();
      const tx = {
        $queryRaw: vi
          .fn()
          .mockResolvedValueOnce([{ id: "bot-1" }])
          .mockResolvedValueOnce([{ id: "computer-1", scope: "dedicated" }])
          .mockResolvedValueOnce([{ id: "run-resumed-card" }]),
        computerExecutionLease: {
          updateManyAndReturn: vi.fn().mockResolvedValue(live ? [] : [{ fence: 8 }]),
          findUnique: vi.fn().mockResolvedValue({ id: "lease-1" }),
          create: vi.fn(),
        },
        run: {
          update: vi.fn().mockResolvedValue({}),
          findFirst: vi.fn().mockResolvedValue({ leaseFence: 2 }),
        },
      };
      const prisma = {
        $transaction: async (work: (client: typeof tx) => unknown) => work(tx),
      } as unknown as PrismaClient;
      const acquiring = acquireDedicatedScreenLeaseFence(prisma, {
        computerId: "computer-1",
        botId: "bot-1",
        runId: "run-resumed-card",
        workerId: "worker-1",
        runFence: 2,
      });
      if (live) await expect(acquiring).rejects.toBeInstanceOf(ComputerBusyError);
      else await expect(acquiring).resolves.toMatchObject({ runId: "run-resumed-card", fence: 8 });
      // A held lease is answered without reading the bot's run history.
      expect(tx.run.findFirst).not.toHaveBeenCalled();
      expect(tx.computerExecutionLease.updateManyAndReturn).toHaveBeenCalledWith({
        where: {
          computerId: "computer-1",
          botId: "bot-1",
          OR: [{ expiresAt: { lte: expect.any(Date) } }, { runId: "run-resumed-card" }],
        },
        data: { runId: "run-resumed-card", expiresAt: expect.any(Date), fence: { increment: 1 } },
        select: { fence: true },
      });
      expect(
        tx.computerExecutionLease.updateManyAndReturn.mock.calls[0]?.[0].data.expiresAt.getTime(),
      ).toBeGreaterThan(now.getTime());
    },
  );

  it("retries a dedicated screen lease after a write conflict but not a busy computer", async () => {
    const tx = {
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([{ id: "bot-1" }])
        .mockResolvedValueOnce([{ id: "computer-1", scope: "dedicated" }])
        .mockResolvedValueOnce([{ id: "run-1" }])
        .mockResolvedValueOnce([]),
      computerExecutionLease: {
        updateManyAndReturn: vi.fn().mockResolvedValue([{ fence: 3 }]),
        create: vi.fn(),
      },
      run: { findFirst: vi.fn(), update: vi.fn(async () => ({})) },
    };
    const conflict = Object.assign(new Error("write conflict"), { code: "P2034" });
    const $transaction = vi
      .fn()
      .mockRejectedValueOnce(conflict)
      .mockImplementation(async (work: (client: typeof tx) => unknown) => work(tx));
    const prisma = { $transaction } as unknown as PrismaClient;
    const input = {
      computerId: "computer-1",
      botId: "bot-1",
      runId: "run-1",
      workerId: "worker-1",
      runFence: 1,
    };

    await expect(acquireDedicatedScreenLeaseFence(prisma, input)).resolves.toMatchObject({
      fence: 3,
    });
    expect($transaction).toHaveBeenCalledTimes(2);

    await expect(acquireDedicatedScreenLeaseFence(prisma, input)).rejects.toBeInstanceOf(
      ComputerBusyError,
    );
    expect($transaction).toHaveBeenCalledTimes(3);
  });

  it.each([false, true])("admits only a stale Team boot for recovery (stale=%s)", async (stale) => {
    const prisma = leasePrisma({ scope: "team" });
    prisma.findUniqueOrThrow.mockResolvedValue({
      scope: "team",
      state: "booting",
      restorePending: true,
      updatedAt: stale ? new Date(0) : new Date(),
    });
    const acquire = acquireComputerExecutionLease(prisma.client, {
      computerId: "computer-1",
      botId: "bot-1",
      runId: "recovering-run",
      workerId: "worker-1",
      runFence: 1,
    });

    if (stale) {
      await expect(acquire).resolves.toMatchObject({ runId: "recovering-run", fence: 1 });
      expect(prisma.queryRaw).toHaveBeenLastCalledWith(
        expect.arrayContaining([expect.stringContaining("FOR NO KEY UPDATE SKIP LOCKED")]),
        "computer-1",
        "booting",
        new Date(0),
      );
    } else {
      await expect(acquire).rejects.toBeInstanceOf(ComputerBusyError);
    }
  });

  it("acquires a team lease on a stale suspending computer", async () => {
    const prisma = leasePrisma({ scope: "team" });
    prisma.findUniqueOrThrow.mockResolvedValue({
      scope: "team",
      state: "suspending",
      updatedAt: new Date("2024-01-01T00:00:00.000Z"),
    });

    await expect(
      acquireComputerExecutionLease(prisma.client, {
        workerId: "worker-1",
        runFence: 1,
        computerId: "computer-1",
        runId: "run-1",
        botId: "bot-1",
      }),
    ).resolves.toEqual({
      computerId: "computer-1",
      botId: "bot-1",
      runId: "run-1",
      fence: 1,
    });
  });

  it("gives a run its team lease while the computer goes to sleep", async () => {
    const prisma = leasePrisma({ scope: "team" });
    prisma.findUniqueOrThrow.mockResolvedValue({
      scope: "team",
      state: "suspending",
      updatedAt: new Date(),
    });

    await expect(
      acquireComputerExecutionLease(prisma.client, {
        workerId: "worker-1",
        runFence: 1,
        computerId: "computer-1",
        runId: "run-1",
        botId: "bot-1",
      }),
    ).resolves.toMatchObject({ runId: "run-1", fence: 1 });
  });

  it("refuses an API operation a team lease while suspension is still in progress", async () => {
    const prisma = leasePrisma({ scope: "team" });
    prisma.findUniqueOrThrow.mockResolvedValue({
      scope: "team",
      state: "suspending",
      updatedAt: new Date(),
    });

    await expect(
      acquireComputerExecutionLease(prisma.client, {
        computerId: "computer-1",
        runId: "run-1",
        botId: "bot-1",
      }),
    ).rejects.toThrow("Computer is busy");
    expect(prisma.create).not.toHaveBeenCalled();
  });

  it("rolls back an API operation's lease that races with computer suspension", async () => {
    const prisma = leasePrisma({ scope: "team" });
    prisma.findUniqueOrThrow
      .mockResolvedValueOnce({ scope: "team", state: "running" })
      .mockResolvedValue({ scope: "team", state: "suspending" });

    await expect(
      acquireComputerExecutionLease(prisma.client, {
        computerId: "computer-1",
        runId: "run-1",
        botId: "bot-1",
      }),
    ).rejects.toThrow("Computer is busy");
    expect(prisma.updateMany).not.toHaveBeenCalled();
  });
});

function leasePrisma(options: {
  scope: string;
  reclaim?: boolean;
  fence?: number;
  uniqueConflict?: boolean;
}) {
  const updateMany = vi.fn().mockResolvedValue({ count: 1 });
  const deleteMany = vi.fn().mockResolvedValue({ count: 1 });
  const updateManyAndReturn = vi
    .fn()
    .mockResolvedValue(options.reclaim ? [{ fence: options.fence ?? 1 }] : []);
  const create = vi.fn().mockImplementation(async () => {
    if (options.uniqueConflict) {
      throw Object.assign(new Error("unique"), { code: "P2002" });
    }
    return { fence: 1 };
  });
  const findUniqueOrThrow = vi.fn().mockResolvedValue({
    scope: options.scope,
    state: "running",
  });
  const queryRaw = vi.fn().mockResolvedValue([{ id: "run-1" }]);
  const client = {
    $queryRaw: queryRaw,
    run: { update: vi.fn().mockResolvedValue({}) },
    computer: { findUniqueOrThrow, findFirst: vi.fn().mockResolvedValue({ id: "computer-1" }) },
    computerExecutionLease: { updateManyAndReturn, create, updateMany, deleteMany },
  };
  return {
    client: {
      ...client,
      $transaction: vi.fn(async (callback: (tx: typeof client) => unknown) => callback(client)),
    } as unknown as PrismaClient,
    queryRaw,
    updateMany,
    updateManyAndReturn,
    create,
    deleteMany,
    findUniqueOrThrow,
  };
}

describe("computer replacement", () => {
  it("replaces a wedged computer and restores the durable home", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-replace-"));
    const homeRoot = await mkdtemp(path.join(tmpdir(), "rakazo-replace-home-"));
    const home = new LocalAgentHomeStore(homeRoot);
    const sandbox = new FakeSandboxProvider();
    const first = await sandbox.provision({ botId: "bot-1", homePath: dataDir }, context);
    await sandbox.writeFile(
      first,
      { path: "notes/keep.txt", content: new TextEncoder().encode("saved") },
      context,
    );
    const revision = await checkpointComputerWorkspace(home, sandbox, "bot-1", first, context);

    const computerRecord = {
      id: "computer-1",
      homeKey: "bot-1",
      providerRef: first.providerRef,
      kind: "fake",
      scope: "dedicated",
      state: "running",
      controlLeaseId: null,
      updatedAt: new Date("2024-01-01T00:00:00.000Z"),
      homeRevision: revision,
    };
    const findUniqueOrThrow = vi
      .fn()
      .mockResolvedValueOnce(computerRecord)
      .mockResolvedValueOnce({ ...computerRecord, state: "stopped", providerRef: null })
      .mockResolvedValue({
        ...computerRecord,
        state: "stopped",
        providerRef: null,
      });
    const updateMany = vi
      .fn()
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValue({ count: 1 });
    const update = vi.fn().mockResolvedValue({});
    const prisma = {
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
      $queryRaw: vi.fn(async () => []),
      space: { findUnique: vi.fn(async () => null) },
      computer: {
        findUniqueOrThrow,
        updateMany,
        update,
        findFirst: vi
          .fn()
          .mockResolvedValue({ state: "running", restorePending: false, screenGeneration: 0 }),
      },
      computerExecutionLease: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
      run: { findFirst: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient;

    const exportWorkspace = vi.spyOn(sandbox, "exportWorkspace");
    const destroy = vi.spyOn(sandbox, "destroy");
    try {
      const ref = await replaceComputer(
        {
          prisma,
          sandbox,
          home,
          jobs: jobQueue(),
          events: {} as ThreadEvents,
          dataDir,
        },
        "computer-1",
        "recover",
        context,
      );
      expect(exportWorkspace).toHaveBeenCalledOnce();
      expect(destroy).toHaveBeenCalledOnce();
      expect(exportWorkspace.mock.invocationCallOrder[0]).toBeLessThan(
        destroy.mock.invocationCallOrder[0]!,
      );
      expect(ref.fresh).toBe(true);
      expect(new TextDecoder().decode(await sandbox.readFile(ref, "notes/keep.txt", context))).toBe(
        "saved",
      );
      await rm(dataDir, { recursive: true, force: true });
      await rm(homeRoot, { recursive: true, force: true });
    } catch (error) {
      await rm(dataDir, { recursive: true, force: true });
      await rm(homeRoot, { recursive: true, force: true });
      throw error;
    }
  });

  it("rejects replacement while another team bot holds the computer", async () => {
    const prisma = {
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
      $queryRaw: vi.fn(async () => []),
      space: { findUnique: vi.fn(async () => null) },
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "computer-1",
          homeKey: "bot-1",
          providerRef: "provider-1",
          kind: "fake",
          scope: "team",
          state: "running",
          controlLeaseId: null,
          updatedAt: new Date("2024-01-01T00:00:00.000Z"),
        }),
        updateMany: vi.fn().mockResolvedValueOnce({ count: 1 }),
      },
      run: {
        findFirst: vi.fn().mockResolvedValue({ id: "other-run" }),
      },
    } as unknown as PrismaClient;
    await expect(
      replaceComputer(
        {
          prisma,
          sandbox: new FakeSandboxProvider(),
          home: {} as AgentHomeStore,
          jobs: jobQueue(),
          events: {} as ThreadEvents,
        },
        "computer-1",
        "reset",
        context,
      ),
    ).rejects.toBeInstanceOf(ComputerBusyError);
  });

  it("refuses Recover and Update on a stale suspending computer", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const prisma = transactional({
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "computer-1",
          homeKey: "bot-1",
          providerRef: "provider-1",
          kind: "fake",
          scope: "team",
          state: "suspending",
          controlLeaseId: null,
          updatedAt: new Date("2024-01-01T00:00:00.000Z"),
        }),
        updateMany,
      },
      computerExecutionLease: { findFirst: vi.fn().mockResolvedValue(null) },
      run: { findFirst: vi.fn().mockResolvedValue(null) },
    });

    for (const mode of ["recover", "update"] as const) {
      await expect(
        replaceComputer(
          {
            prisma,
            sandbox: new FakeSandboxProvider(),
            home: {} as AgentHomeStore,
            jobs: jobQueue(),
            events: {} as ThreadEvents,
          },
          "computer-1",
          mode,
          context,
        ),
      ).rejects.toBeInstanceOf(ComputerBusyError);
    }
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("resets a computer a crashed worker left suspending", async () => {
    // No live lease and the suspend stamp is older than an execution-lease TTL:
    // Reset must reach the claim instead of answering "Computer is busy" for good.
    const updateMany = vi.fn().mockResolvedValue({ count: 0 });
    const stale = new Date("2024-01-01T00:00:00.000Z");
    const prisma = {
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
      $queryRaw: vi.fn(async () => []),
      space: { findUnique: vi.fn(async () => null) },
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "computer-1",
          homeKey: "bot-1",
          providerRef: "provider-1",
          kind: "fake",
          scope: "team",
          state: "suspending",
          controlLeaseId: null,
          updatedAt: stale,
        }),
        updateMany,
      },
      computerExecutionLease: { findFirst: vi.fn().mockResolvedValue(null) },
      run: { findFirst: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient;

    await expect(
      replaceComputer(
        {
          prisma,
          sandbox: new FakeSandboxProvider(),
          home: {} as AgentHomeStore,
          jobs: jobQueue(),
          events: {} as ThreadEvents,
        },
        "computer-1",
        "reset",
        context,
      ),
    ).rejects.toBeInstanceOf(ComputerBusyError);
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ state: "suspending", updatedAt: stale }),
      }),
    );
  });

  it("refuses Reset on a fresh suspending claim", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const nowMs = Date.parse("2024-06-01T12:00:00.000Z");
    const prisma = transactional({
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "computer-1",
          homeKey: "bot-1",
          providerRef: "provider-1",
          kind: "fake",
          scope: "team",
          state: "suspending",
          controlLeaseId: null,
          updatedAt: new Date(nowMs),
        }),
        updateMany,
      },
      computerExecutionLease: { findFirst: vi.fn().mockResolvedValue(null) },
      run: { findFirst: vi.fn().mockResolvedValue(null) },
    });
    const now = vi.spyOn(Date, "now").mockReturnValue(nowMs);

    try {
      await expect(
        replaceComputer(
          {
            prisma,
            sandbox: new FakeSandboxProvider(),
            home: {} as AgentHomeStore,
            jobs: jobQueue(),
            events: {} as ThreadEvents,
          },
          "computer-1",
          "reset",
          context,
        ),
      ).rejects.toBeInstanceOf(ComputerBusyError);
      expect(updateMany).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it("refuses Reset on a stale suspending row while a run is still active", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const prisma = transactional({
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "computer-1",
          homeKey: "bot-1",
          providerRef: "provider-1",
          kind: "fake",
          scope: "team",
          state: "suspending",
          controlLeaseId: null,
          updatedAt: new Date("2024-01-01T00:00:00.000Z"),
        }),
        updateMany,
      },
      computerExecutionLease: { findFirst: vi.fn().mockResolvedValue(null) },
      run: { findFirst: vi.fn().mockResolvedValue({ id: "live-run" }) },
    });

    await expect(
      replaceComputer(
        {
          prisma,
          sandbox: new FakeSandboxProvider(),
          home: {} as AgentHomeStore,
          jobs: jobQueue(),
          events: {} as ThreadEvents,
        },
        "computer-1",
        "reset",
        context,
      ),
    ).rejects.toBeInstanceOf(ComputerBusyError);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("resets a computer a crashed worker left booting", async () => {
    // No live lease from anyone else: the worker that set "booting" is gone, so Reset must
    // reach the claim instead of answering "Computer is busy" for good.
    const updateMany = vi.fn().mockResolvedValue({ count: 0 });
    const prisma = {
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
      $queryRaw: vi.fn(async () => []),
      space: { findUnique: vi.fn(async () => null) },
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "computer-1",
          homeKey: "bot-1",
          providerRef: "",
          kind: "fake",
          scope: "dedicated",
          state: "booting",
          controlLeaseId: null,
          updatedAt: new Date("2024-01-01T00:00:00.000Z"),
        }),
        updateMany,
      },
      computerExecutionLease: { findFirst: vi.fn().mockResolvedValue(null) },
      run: { findFirst: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient;

    await expect(
      replaceComputer(
        {
          prisma,
          sandbox: new FakeSandboxProvider(),
          home: {} as AgentHomeStore,
          jobs: jobQueue(),
          events: {} as ThreadEvents,
        },
        "computer-1",
        "reset",
        context,
      ),
    ).rejects.toBeInstanceOf(ComputerBusyError);
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ state: "booting" }) }),
    );
  });

  it("refuses a booting computer another bot is still holding", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const prisma = transactional({
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "computer-1",
          homeKey: "bot-1",
          providerRef: "",
          kind: "fake",
          scope: "team",
          state: "booting",
          controlLeaseId: null,
          updatedAt: new Date("2024-01-01T00:00:00.000Z"),
        }),
        updateMany,
      },
      computerExecutionLease: {
        findFirst: vi.fn().mockResolvedValue({ id: "lease-other-bot" }),
      },
      run: { findFirst: vi.fn().mockResolvedValue(null) },
    });

    await expect(
      replaceComputer(
        {
          prisma,
          sandbox: new FakeSandboxProvider(),
          home: {} as AgentHomeStore,
          jobs: jobQueue(),
          events: {} as ThreadEvents,
        },
        "computer-1",
        "reset",
        context,
      ),
    ).rejects.toBeInstanceOf(ComputerBusyError);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("refuses Reset on a fresh dedicated booting claim", async () => {
    // Dedicated computers never write an execution-lease row, so foreign-lease checks alone
    // cannot see an in-flight boot. A fresh claim stamp must keep Reset from destroying it.
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const nowMs = Date.parse("2024-06-01T12:00:00.000Z");
    const prisma = transactional({
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "computer-1",
          homeKey: "bot-1",
          providerRef: "",
          kind: "fake",
          scope: "dedicated",
          state: "booting",
          controlLeaseId: null,
          updatedAt: new Date(nowMs),
        }),
        updateMany,
      },
      computerExecutionLease: { findFirst: vi.fn().mockResolvedValue(null) },
      run: { findFirst: vi.fn().mockResolvedValue(null) },
    });
    const now = vi.spyOn(Date, "now").mockReturnValue(nowMs);

    try {
      await expect(
        replaceComputer(
          {
            prisma,
            sandbox: new FakeSandboxProvider(),
            home: {} as AgentHomeStore,
            jobs: jobQueue(),
            events: {} as ThreadEvents,
          },
          "computer-1",
          "reset",
          context,
        ),
      ).rejects.toBeInstanceOf(ComputerBusyError);
      expect(updateMany).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it("refuses Reset on a stale dedicated booting row while a run is still active", async () => {
    // Stamp is old enough to look abandoned, but a live run still owns the provision.
    // Refuse before claiming suspending so we do not bump @updatedAt under the provisioner.
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const prisma = transactional({
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "computer-1",
          homeKey: "bot-1",
          providerRef: "",
          kind: "fake",
          scope: "dedicated",
          state: "booting",
          controlLeaseId: null,
          updatedAt: new Date("2024-01-01T00:00:00.000Z"),
        }),
        updateMany,
      },
      computerExecutionLease: { findFirst: vi.fn().mockResolvedValue(null) },
      run: { findFirst: vi.fn().mockResolvedValue({ id: "live-run" }) },
    });

    await expect(
      replaceComputer(
        {
          prisma,
          sandbox: new FakeSandboxProvider(),
          home: {} as AgentHomeStore,
          jobs: jobQueue(),
          events: {} as ThreadEvents,
        },
        "computer-1",
        "reset",
        context,
      ),
    ).rejects.toBeInstanceOf(ComputerBusyError);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("rejects replacement while any bot holds user control", async () => {
    const prisma = transactional({
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "computer-1",
          homeKey: "bot-1",
          providerRef: "provider-1",
          kind: "fake",
          scope: "team",
          state: "running",
          controlHolder: "user",
          controlLeaseId: "lease-1",
          controlLeaseExpiresAt: new Date(Date.now() + 60_000),
          controlBotId: "other-bot",
        }),
      },
    });
    await expect(
      replaceComputer(
        {
          prisma,
          sandbox: new FakeSandboxProvider(),
          home: {} as AgentHomeStore,
          jobs: jobQueue(),
          events: {} as ThreadEvents,
        },
        "computer-1",
        "recover",
        context,
      ),
    ).rejects.toBeInstanceOf(ComputerBusyError);
  });

  it("does not treat stale user control without a lease as busy during reset", async () => {
    const updateMany = vi
      .fn()
      .mockResolvedValueOnce({ count: 1 }) // clearInactiveUserComputerControl
      .mockResolvedValueOnce({ count: 0 }); // suspending claim races
    const findUniqueOrThrow = vi
      .fn()
      .mockResolvedValueOnce({
        id: "computer-1",
        homeKey: "bot-1",
        providerRef: "provider-1",
        kind: "fake",
        scope: "dedicated",
        state: "running",
        controlHolder: "user",
        controlLeaseId: null,
        updatedAt: new Date("2024-01-01T00:00:00.000Z"),
        controlLeaseExpiresAt: null,
        controlBotId: "bot-1",
      })
      .mockResolvedValueOnce({
        id: "computer-1",
        homeKey: "bot-1",
        providerRef: "provider-1",
        kind: "fake",
        scope: "dedicated",
        state: "running",
        controlHolder: "none",
        controlLeaseId: null,
        updatedAt: new Date("2024-01-01T00:00:00.000Z"),
        controlLeaseExpiresAt: null,
        controlBotId: null,
      });
    const prisma = {
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
      $queryRaw: vi.fn(async () => []),
      space: { findUnique: vi.fn(async () => null) },
      computer: {
        findUniqueOrThrow,
        updateMany,
      },
      run: { findFirst: vi.fn() },
    } as unknown as PrismaClient;

    await expect(
      replaceComputer(
        {
          prisma,
          sandbox: new FakeSandboxProvider(),
          home: {} as AgentHomeStore,
          jobs: jobQueue(),
          events: {} as ThreadEvents,
        },
        "computer-1",
        "reset",
        context,
      ),
    ).rejects.toBeInstanceOf(ComputerBusyError);

    expect(updateMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: expect.objectContaining({ id: "computer-1", controlHolder: "user" }),
        data: expect.objectContaining({ controlHolder: "none" }),
      }),
    );
    expect(updateMany).toHaveBeenCalledTimes(2);
    expect(prisma.run.findFirst).not.toHaveBeenCalled();
  });

  it("keeps a parked lease for retry if Reset cannot destroy the guest", async () => {
    const destroy = vi.fn().mockRejectedValue(new Error("provider unavailable"));
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
      $queryRaw: vi.fn(async () => []),
      space: { findUnique: vi.fn(async () => null) },
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue(
          idleTakeoverComputer({
            state: "suspended",
            controlHolder: "none",
            controlLeaseExpiresAt: new Date(0),
          }),
        ),
        updateMany,
      },
      run: { findFirst: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient;
    await expect(
      replaceComputer(replaceDeps(prisma, { destroy }), "computer-1", "reset", context),
    ).rejects.toThrow("provider unavailable");
    expect(updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: { state: "suspended" } }),
    );
  });

  it("hands an idle takeover back only as part of the reset claim", async () => {
    const setScreenControl = vi.fn().mockRejectedValue(new Error("provider unavailable"));
    const destroy = vi.fn();
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
      $queryRaw: vi.fn(async () => []),
      space: { findUnique: vi.fn(async () => null) },
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue(idleTakeoverComputer()),
        updateMany,
      },
      run: { findFirst: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient;

    const deps = replaceDeps(prisma, { setScreenControl, destroy });
    await expect(
      replaceComputer(deps, "computer-1", "reset", context, "none", undefined, {
        handBackIdleTakeover: true,
      }),
    ).rejects.toBeInstanceOf(ComputerBusyError);

    expect(destroy).not.toHaveBeenCalled();
    // The hand back rolled back, so the person's control and its recording stay.
    expect(deps.events.draftRecordingsOfLease).not.toHaveBeenCalled();
    expect(updateMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: expect.objectContaining({
          controlHolder: "user",
          controlBotId: "bot-1",
          controlLeaseId: "lease-1",
        }),
        data: expect.objectContaining({
          state: "suspending",
          controlHolder: "none",
          controlLeaseId: null,
        }),
      }),
    );
    expect(updateMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        data: expect.objectContaining({
          state: "running",
          controlHolder: "user",
          controlLeaseId: "lease-1",
          controlBotId: "bot-1",
        }),
      }),
    );
  });

  it("does not revoke the screen when the reset claim loses", async () => {
    const setScreenControl = vi.fn();
    const prisma = {
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
      $queryRaw: vi.fn(async () => []),
      space: { findUnique: vi.fn(async () => null) },
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue(idleTakeoverComputer()),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      run: { findFirst: vi.fn() },
    } as unknown as PrismaClient;

    await expect(
      replaceComputer(
        replaceDeps(prisma, { setScreenControl }),
        "computer-1",
        "reset",
        context,
        "none",
        undefined,
        { handBackIdleTakeover: true },
      ),
    ).rejects.toBeInstanceOf(ComputerBusyError);

    expect(setScreenControl).not.toHaveBeenCalled();
    expect(prisma.run.findFirst).not.toHaveBeenCalled();
  });

  it("blocks reset while an expired lease's provider revocation fails", async () => {
    const computer = {
      id: "computer-1",
      homeKey: "bot-1",
      providerRef: "provider-1",
      kind: "fake",
      scope: "dedicated",
      state: "running",
      controlHolder: "user",
      controlLeaseId: "lease-1",
      controlLeaseExpiresAt: new Date(Date.now() - 60_000),
      controlBotId: null,
      spaceId: "space-1",
      userId: "user-1",
    };
    const findUniqueOrThrow = vi.fn().mockResolvedValue(computer);
    const findUnique = vi.fn().mockResolvedValue(computer);
    const prisma = transactional({
      computer: {
        findUniqueOrThrow,
        findUnique,
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      run: { findFirst: vi.fn() },
    });
    const sandbox = Object.assign(new FakeSandboxProvider(), {
      setScreenControl: async () => {
        throw new Error("provider unavailable");
      },
    }) as SandboxProvider;

    await expect(
      replaceComputer(
        {
          prisma,
          sandbox,
          home: {} as AgentHomeStore,
          jobs: jobQueue(),
          events: {} as ThreadEvents,
        },
        "computer-1",
        "reset",
        context,
      ),
    ).rejects.toThrow("provider unavailable");
    // Input is denied, but the lease id stays so the expiry job retries the revoke.
    expect(prisma.computer.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.computer.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "computer-1", controlLeaseId: "lease-1" }),
      data: { controlLeaseExpiresAt: new Date(0) },
    });
  });

  it("rejects replacement when control is claimed before the suspending lock", async () => {
    const prisma = {
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
      $queryRaw: vi.fn(async () => []),
      space: { findUnique: vi.fn(async () => null) },
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "computer-1",
          homeKey: "bot-1",
          providerRef: "provider-1",
          kind: "fake",
          scope: "dedicated",
          state: "running",
          controlHolder: "none",
          controlLeaseId: null,
          updatedAt: new Date("2024-01-01T00:00:00.000Z"),
          controlLeaseExpiresAt: null,
          controlBotId: null,
        }),
        updateMany: vi.fn().mockResolvedValueOnce({ count: 0 }),
      },
      run: { findFirst: vi.fn() },
    } as unknown as PrismaClient;
    await expect(
      replaceComputer(
        {
          prisma,
          sandbox: new FakeSandboxProvider(),
          home: {} as AgentHomeStore,
          jobs: jobQueue(),
          events: {} as ThreadEvents,
        },
        "computer-1",
        "recover",
        context,
      ),
    ).rejects.toBeInstanceOf(ComputerBusyError);
    expect(prisma.computer.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          state: "running",
          OR: expect.arrayContaining([
            { controlHolder: { not: "user" } },
            { controlLeaseId: null },
            { controlLeaseExpiresAt: null },
            { controlLeaseExpiresAt: { lte: expect.any(Date) } },
          ]),
        }),
      }),
    );
  });

  it("rejects replacement of a stopped computer while a run is still active", async () => {
    const updateMany = vi
      .fn()
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 });
    const prisma = {
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
      $queryRaw: vi.fn(async () => []),
      space: { findUnique: vi.fn(async () => null) },
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "computer-1",
          homeKey: "bot-1",
          providerRef: null,
          kind: "fake",
          scope: "dedicated",
          state: "stopped",
          controlLeaseId: null,
          updatedAt: new Date("2024-01-01T00:00:00.000Z"),
        }),
        updateMany,
      },
      run: {
        findFirst: vi.fn().mockResolvedValue({ id: "active-run" }),
      },
    } as unknown as PrismaClient;
    await expect(
      replaceComputer(
        {
          prisma,
          sandbox: new FakeSandboxProvider(),
          home: {} as AgentHomeStore,
          jobs: jobQueue(),
          events: {} as ThreadEvents,
        },
        "computer-1",
        "recover",
        context,
      ),
    ).rejects.toBeInstanceOf(ComputerBusyError);
    expect(updateMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: expect.objectContaining({ id: "computer-1", state: "stopped" }),
        data: { state: "suspending", updatedAt: expect.any(Date) },
      }),
    );
    expect(updateMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: { id: "computer-1", state: "suspending", updatedAt: expect.any(Date) },
        data: { state: "stopped" },
      }),
    );
  });

  it("rejects replacement of a suspended computer while a run is still active", async () => {
    const updateMany = vi
      .fn()
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 });
    const prisma = {
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
      $queryRaw: vi.fn(async () => []),
      space: { findUnique: vi.fn(async () => null) },
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "computer-1",
          homeKey: "bot-1",
          providerRef: "provider-1",
          kind: "fake",
          scope: "dedicated",
          state: "suspended",
          controlLeaseId: null,
          updatedAt: new Date("2024-01-01T00:00:00.000Z"),
        }),
        updateMany,
      },
      run: {
        findFirst: vi.fn().mockResolvedValue({ id: "active-run" }),
      },
    } as unknown as PrismaClient;
    await expect(
      replaceComputer(
        {
          prisma,
          sandbox: new FakeSandboxProvider(),
          home: {} as AgentHomeStore,
          jobs: jobQueue(),
          events: {} as ThreadEvents,
        },
        "computer-1",
        "update",
        context,
      ),
    ).rejects.toBeInstanceOf(ComputerBusyError);
    expect(updateMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: expect.objectContaining({ id: "computer-1", state: "suspended" }),
        data: { state: "suspending", updatedAt: expect.any(Date) },
      }),
    );
    expect(updateMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: { id: "computer-1", state: "suspending", updatedAt: expect.any(Date) },
        data: { state: "suspended" },
      }),
    );
  });

  it("claims a stopped computer before teardown so concurrent replacements serialize", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-replace-stopped-claim-"));
    const updateMany = vi
      .fn()
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValue({ count: 1 });
    const update = vi.fn().mockResolvedValue({});
    const findUniqueOrThrow = vi
      .fn()
      .mockResolvedValueOnce({
        id: "computer-1",
        homeKey: "bot-1",
        providerRef: null,
        kind: "fake",
        scope: "dedicated",
        state: "stopped",
        controlLeaseId: null,
        updatedAt: new Date("2024-01-01T00:00:00.000Z"),
      })
      .mockResolvedValue({
        id: "computer-1",
        homeKey: "bot-1",
        providerRef: null,
        kind: "fake",
        scope: "dedicated",
        state: "stopped",
        controlLeaseId: null,
        updatedAt: new Date("2024-01-01T00:00:00.000Z"),
      });
    const prisma = {
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
      $queryRaw: vi.fn(async () => []),
      space: { findUnique: vi.fn(async () => null) },
      computer: { findUniqueOrThrow, updateMany, update },
      run: { findFirst: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient;
    const sandbox = new FakeSandboxProvider();

    try {
      await replaceComputer(
        {
          prisma,
          sandbox,
          home: new LocalAgentHomeStore(dataDir),
          jobs: jobQueue(),
          events: {} as ThreadEvents,
          dataDir,
        },
        "computer-1",
        "recover",
        context,
      );
      expect(updateMany).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          where: expect.objectContaining({ id: "computer-1", state: "stopped" }),
          data: { state: "suspending", updatedAt: expect.any(Date) },
        }),
      );
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("rejects a second claim on a stopped computer that is already suspending", async () => {
    const prisma = {
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
      $queryRaw: vi.fn(async () => []),
      space: { findUnique: vi.fn(async () => null) },
      computer: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "computer-1",
          homeKey: "bot-1",
          providerRef: null,
          kind: "fake",
          scope: "dedicated",
          state: "stopped",
          controlLeaseId: null,
          updatedAt: new Date("2024-01-01T00:00:00.000Z"),
        }),
        updateMany: vi.fn().mockResolvedValueOnce({ count: 0 }),
      },
      run: { findFirst: vi.fn() },
    } as unknown as PrismaClient;
    await expect(
      replaceComputer(
        {
          prisma,
          sandbox: new FakeSandboxProvider(),
          home: {} as AgentHomeStore,
          jobs: jobQueue(),
          events: {} as ThreadEvents,
        },
        "computer-1",
        "reset",
        context,
      ),
    ).rejects.toBeInstanceOf(ComputerBusyError);
    expect(prisma.run.findFirst).not.toHaveBeenCalled();
  });

  it.each([
    {
      action: "recover",
      failure: new Error("ECONNRESET"),
      reason: "checkpoint_failed",
      phase: "export",
    },
    {
      action: "update",
      failure: sandboxNotFoundError("missing unsaved disk"),
      reason: "recovery_required",
      phase: "export",
    },
    {
      action: "update",
      failure: sandboxNotFoundError("missing sandbox"),
      reason: "sandbox_gone",
      phase: "export",
    },
    {
      action: "recover",
      failure: new Error("ENOSPC"),
      reason: "checkpoint_failed",
      phase: "staging",
    },
  ] as const)(
    "records the action when $action skips a checkpoint ($reason, $phase)",
    async ({ action, failure, reason, phase }) => {
      const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-recover-checkpoint-"));
      const homeRoot = await mkdtemp(path.join(tmpdir(), "rakazo-recover-checkpoint-home-"));
      const home = new LocalAgentHomeStore(homeRoot);
      const sandbox = new FakeSandboxProvider();
      const first = await sandbox.provision({ botId: "bot-1", homePath: dataDir }, context);
      if (phase === "staging") vi.spyOn(home, "createStaging").mockRejectedValueOnce(failure);
      const exportWorkspace = vi.spyOn(sandbox, "exportWorkspace").mockImplementation(() => {
        throw failure;
      });

      const computerRecord = {
        id: "computer-1",
        homeKey: "bot-1",
        providerRef: first.providerRef,
        kind: "fake",
        scope: "dedicated",
        state: "running",
        controlLeaseId: null,
        updatedAt: new Date("2024-01-01T00:00:00.000Z"),
        homeRevision: reason === "recovery_required" ? "empty" : "saved",
        homeRevisionAt: new Date("2024-01-01T00:00:00.000Z"),
      };
      const findUniqueOrThrow = vi
        .fn()
        .mockResolvedValueOnce(computerRecord)
        .mockResolvedValue({
          ...computerRecord,
          state: "stopped",
          providerRef: null,
        });
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const update = vi.fn().mockResolvedValue({});
      const prisma = {
        $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
        $queryRaw: vi.fn(async () => []),
        space: { findUnique: vi.fn(async () => null) },
        computer: {
          findUniqueOrThrow,
          updateMany,
          update,
          findFirst: vi
            .fn()
            .mockResolvedValue({ state: "running", restorePending: false, screenGeneration: 0 }),
        },
        run: { findFirst: vi.fn().mockResolvedValue(null) },
      } as unknown as PrismaClient;
      const destroy = vi.spyOn(sandbox, "destroy");

      const sink = createTestSink();
      installLogger(createLogger({ service: "test", sinks: [sink] }));
      try {
        const replacement = replaceComputer(
          {
            prisma,
            sandbox,
            home,
            jobs: jobQueue(),
            events: {} as ThreadEvents,
            dataDir,
          },
          "computer-1",
          action,
          context,
        );
        if (reason === "recovery_required") {
          await expect(replacement).rejects.toMatchObject({
            name: "ComputerRecoveryRequiredError",
          });
          expect(destroy).not.toHaveBeenCalled();
          expect(updateMany).not.toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ providerRef: null }) }),
          );
          return;
        }
        const ref = await replacement;
        expect(destroy).toHaveBeenCalledOnce();
        if (phase === "export") {
          expect(exportWorkspace).toHaveBeenCalledOnce();
          expect(exportWorkspace.mock.invocationCallOrder[0]).toBeLessThan(
            destroy.mock.invocationCallOrder[0]!,
          );
        } else expect(exportWorkspace).not.toHaveBeenCalled();
        expect(ref.fresh).toBe(true);
        expect(sink.events).toContainEqual(
          expect.objectContaining({
            message: "computer.checkpoint_skipped",
            action,
            "computer.id": "computer-1",
            "bot.id": "bot-1",
            "error.type": failure.name,
            reason,
            homeRevisionAt: computerRecord.homeRevisionAt,
          }),
        );
      } finally {
        installLogger(createLogger({ service: "test", level: "off", sinks: [] }));
        await rm(dataDir, { recursive: true, force: true });
        await rm(homeRoot, { recursive: true, force: true });
      }
    },
  );

  it.each(["hold check", "checkpoint", "superseded export"])(
    "aborts update when the %s fails before teardown",
    async (stage) => {
      const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-update-checkpoint-"));
      const homeRoot = await mkdtemp(path.join(tmpdir(), "rakazo-update-checkpoint-home-"));
      const home = new LocalAgentHomeStore(homeRoot);
      const sandbox = new FakeSandboxProvider();
      const first = await sandbox.provision({ botId: "bot-1", homePath: dataDir }, context);
      if (stage === "checkpoint")
        vi.spyOn(sandbox, "exportWorkspace").mockImplementation(() => {
          throw new Error("ECONNRESET");
        });

      const computerRecord = {
        id: "computer-1",
        homeKey: "bot-1",
        providerRef: first.providerRef,
        kind: "fake",
        scope: "dedicated",
        state: "running",
        controlLeaseId: null,
        updatedAt: new Date("2024-01-01T00:00:00.000Z"),
        homeRevision: null,
      };
      const updateMany = vi
        .fn()
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValue({ count: 1 });
      if (stage === "hold check")
        updateMany.mockRejectedValueOnce(
          Object.assign(new Error("database restarting"), { code: "57P03" }),
        );
      const prisma = {
        $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
        $queryRaw: vi.fn(async () => []),
        space: { findUnique: vi.fn(async () => null) },
        computer: {
          findUniqueOrThrow: vi.fn().mockResolvedValue(computerRecord),
          findFirst: vi
            .fn()
            .mockResolvedValueOnce({
              state: "suspending",
              restorePending: false,
              screenGeneration: 0,
            })
            .mockResolvedValue({ state: "suspending", restorePending: false, screenGeneration: 1 }),
          updateMany,
          update: vi.fn(),
        },
        run: {
          findFirst:
            stage === "hold check"
              ? vi.fn().mockRejectedValue(new Error("ECONNRESET"))
              : vi.fn().mockResolvedValue(null),
        },
      } as unknown as PrismaClient;
      const destroy = vi.spyOn(sandbox, "destroy");

      try {
        await expect(
          replaceComputer(
            {
              prisma,
              sandbox,
              home,
              jobs: jobQueue(),
              events: {} as ThreadEvents,
              dataDir,
            },
            "computer-1",
            "update",
            context,
          ),
        ).rejects.toThrow(stage === "superseded export" ? ComputerBusyError : "ECONNRESET");
        if (stage === "hold check") expect(updateMany).toHaveBeenCalledTimes(3);
        expect(destroy).not.toHaveBeenCalled();
        expect(updateMany).toHaveBeenLastCalledWith({
          where: {
            id: "computer-1",
            state: "suspending",
            ...(stage !== "hold check" ? { maintenanceId: null } : {}),
            updatedAt: expect.any(Date),
          },
          data: { state: "running" },
        });
      } finally {
        await rm(dataDir, { recursive: true, force: true });
        await rm(homeRoot, { recursive: true, force: true });
      }
    },
  );

  it.each(["reset", "recover", "update"] as const)(
    "refuses %s of a live local VM whose raised sizing exceeds host memory without claiming or tearing it down",
    async (mode) => {
      const harness = localComputerHarness({
        deployment: { memoryGb: 8, cpus: 2, screenTimeoutSeconds: 30, autoRecovery: true },
        row: { state: "running", localMemoryGb: 4 },
        activeComputers: [{ localMemoryGb: 8 }],
        stateful: true,
      });
      await expect(
        runLocalProvision(harness, { mode, hostMemoryBytes: 16 * 1024 ** 3 }),
      ).rejects.toMatchObject({
        kind: "CONFLICT",
        message: expect.stringMatching(/memory/i),
      });
      expect(harness.row).toMatchObject({ state: "running", localMemoryGb: 4 });
      expect(harness.updateMany).not.toHaveBeenCalled();
      expect(harness.destroy).not.toHaveBeenCalled();
      expect(harness.stop).not.toHaveBeenCalled();
      expect(harness.releaseScreen).not.toHaveBeenCalled();
      expect(harness.exportWorkspace).not.toHaveBeenCalled();
      expect(harness.provision).not.toHaveBeenCalled();
    },
  );

  it.each(["reset", "recover", "update"] as const)(
    "replaces a live local VM with raised sizing that fits the host (%s)",
    async (mode) => {
      const harness = localComputerHarness({
        deployment: { memoryGb: 8, cpus: 2, screenTimeoutSeconds: 30, autoRecovery: true },
        row: { state: "running", localMemoryGb: 4 },
        provision: vi.fn().mockResolvedValue({
          id: "computer-1",
          botId: "bot-1",
          kind: "local-vm",
          providerRef: "rakazo-replacement",
          fresh: true,
        }),
        stateful: true,
      });
      const ref = await runLocalProvision(harness, { mode, hostMemoryBytes: 16 * 1024 ** 3 });
      expect(ref).toMatchObject({ providerRef: "rakazo-replacement" });
      expect(harness.destroy).toHaveBeenCalledOnce();
      expect(harness.provision).toHaveBeenCalledOnce();
      expect(harness.provision.mock.calls[0]?.[0].localResources).toEqual({
        memoryGb: 8,
        cpus: 2,
      });
      expect(harness.exportWorkspace).toHaveBeenCalledTimes(mode === "reset" ? 0 : 1);
      expect(harness.row).toMatchObject({
        state: "running",
        localMemoryGb: 8,
        providerRef: "rakazo-replacement",
      });
    },
  );

  it.each([
    { storedKind: "desktop", state: "booting", providerRef: "old", localMemoryGb: 8 },
    {
      storedKind: "desktop",
      state: "error",
      providerRef: "old",
      localMemoryGb: 8,
      controlHolder: "user",
    },
    { storedKind: "local-vm", state: "booting", providerRef: null, localMemoryGb: null },
    { storedKind: "local-vm", state: "error", providerRef: null, localMemoryGb: 8 },
  ])(
    "refuses non-local Reset before changing control for $storedKind in state $state",
    async ({ storedKind, ...row }) => {
      const harness = localComputerHarness({ kind: "fake", storedKind, row, stateful: true });
      await expectLocalHostSwitchRefused(harness, { mode: "reset" });
    },
  );

  it.each([
    { storedKind: "desktop", state: "error", providerRef: "previous-host", mode: "reset" },
    { storedKind: "local-vm", state: "booting", providerRef: null, mode: "reset" },
    { storedKind: "local-vm", state: "booting", providerRef: "older-vm", mode: "recover" },
  ] as const)(
    "preserves the $storedKind reservation if $mode cannot clean up an orphan",
    async ({ storedKind, state, providerRef, mode }) => {
      const cleanupError = new Error("orphan cleanup failed");
      const harness = localComputerHarness({
        storedKind,
        deployment: { memoryGb: 4, cpus: 2, screenTimeoutSeconds: 30, autoRecovery: true },
        row: { state, localMemoryGb: 8, providerRef },
        provision: vi.fn().mockRejectedValue(cleanupError),
        stateful: true,
      });
      await expect(runLocalProvision(harness, { mode })).rejects.toBe(cleanupError);
      expect(harness.destroy).toHaveBeenCalledTimes(providerRef ? 1 : 0);
      expect(harness.row).toMatchObject({
        state: "error",
        kind: storedKind,
        providerRef: null,
        localMemoryGb: 8,
      });
    },
  );

  it.each(["reset", undefined] as const)(
    "keeps the provider's legacy allocation when an interrupted boot cannot be cleaned up (%s)",
    async (mode) => {
      const harness = localComputerHarness({
        localSizing: { memoryGb: 8, cpus: 2 },
        deployment: { memoryGb: 4, cpus: 2, screenTimeoutSeconds: 30, autoRecovery: true },
        row: { state: "booting", providerRef: null, localMemoryGb: null },
        provision: vi.fn().mockRejectedValue(new Error("provider offline")),
        stateful: true,
      });
      await expect(runLocalProvision(harness, { mode })).rejects.toThrow("provider offline");
      expect(harness.row).toMatchObject({ state: "error", localMemoryGb: 8 });
    },
  );

  it("keeps a legacy running local VM's provider-sized charge after a failed destroy", async () => {
    const harness = localComputerHarness({
      localSizing: { memoryGb: 7.5, cpus: 2 },
      row: { state: "running", localMemoryGb: null },
      stateful: true,
    });
    harness.destroy.mockRejectedValue(new Error("provider unavailable"));

    await expect(runLocalProvision(harness, { mode: "reset" })).rejects.toThrow(
      "provider unavailable",
    );

    expect(harness.updateMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        data: expect.objectContaining({ state: "suspending", localMemoryGb: 8 }),
      }),
    );
    expect(harness.destroy).toHaveBeenCalledOnce();
    expect(harness.provision).not.toHaveBeenCalled();
    expect(harness.row).toMatchObject({ state: "error", localMemoryGb: 8 });
  });

  it("keeps the full charge until local Reset confirms cleanup, then charges the new sizing", async () => {
    const harness = localComputerHarness({
      storedKind: "desktop",
      deployment: { memoryGb: 4, cpus: 2, screenTimeoutSeconds: 30, autoRecovery: true },
      row: { state: "error", localMemoryGb: 8, providerRef: "previous-host" },
      stateful: true,
    });
    harness.provision.mockImplementationOnce(
      async (request: { beforeLocalVmCreate: () => Promise<void> }) => {
        expect(harness.row).toMatchObject({ state: "booting", localMemoryGb: 8 });
        await request.beforeLocalVmCreate();
        return {
          id: "computer-1",
          botId: "bot-1",
          kind: "local-vm",
          providerRef: "new",
          fresh: true,
        };
      },
    );
    await runLocalProvision(harness, { mode: "reset" });
    expect(harness.destroy).toHaveBeenCalledOnce();
    expect(harness.provision.mock.calls[0]?.[0].localResources).toEqual({ memoryGb: 4, cpus: 2 });
    expect(harness.row).toMatchObject({
      state: "running",
      kind: "local-vm",
      providerRef: "new",
      localMemoryGb: 4,
    });
  });
});

function idleTakeoverComputer(overrides: Record<string, unknown> = {}) {
  return {
    id: "computer-1",
    homeKey: "bot-1",
    providerRef: "provider-1",
    kind: "fake",
    scope: "dedicated",
    state: "running",
    controlHolder: "user",
    controlLeaseId: "lease-1",
    controlLeaseExpiresAt: new Date("2026-01-01T00:00:00.000Z"),
    controlBotId: "bot-1",
    updatedAt: new Date("2024-01-01T00:00:00.000Z"),
    maintenanceId: null,
    spaceId: "workspace-1",
    userId: "user-1",
    ...overrides,
  };
}

function replaceDeps(
  prisma: PrismaClient,
  sandbox: { setScreenControl?: ReturnType<typeof vi.fn>; destroy?: ReturnType<typeof vi.fn> },
) {
  return {
    prisma,
    sandbox: sandbox as unknown as SandboxProvider,
    home: {} as AgentHomeStore,
    jobs: jobQueue(),
    events: {
      append: vi.fn(),
      draftRecordingsOfLease: vi.fn().mockResolvedValue([]),
    } as unknown as ThreadEvents,
  };
}

/** The values of each raw run-closing statement, in order. */
function closedRuns(harness: { prisma: PrismaClient }) {
  return vi.mocked(harness.prisma.$executeRaw).mock.calls.map(([, ...values]) => values);
}

it("fails a changed computer once instead of retrying it as a transient error", async () => {
  const findUnique = vi.fn(async () => ({
    computerId: "replacement",
    archivedAt: null,
    computerSwitching: false,
  }));
  await expect(
    waitForRunComputerLease(
      {
        bot: { findUnique },
        computer: { count: vi.fn(async () => 0) },
        run: { updateMany: vi.fn(async () => ({ count: 1 })) },
      } as unknown as PrismaClient,
      { computerId: "original", botId: "bot", runId: "run", workerId: "worker", runFence: 1 },
      new AbortController().signal,
    ),
  ).rejects.toThrow("computer changed");
  expect(findUnique).toHaveBeenCalledOnce();
});

it("looks again at once when the computer it waits for is signalled, not on its slow backup", async () => {
  vi.useFakeTimers();
  try {
    const bot = { computerId: "computer", archivedAt: null, computerSwitching: true };
    const findUnique = vi.fn(async () => ({ ...bot }));
    const realtime = new (class extends InMemoryRealtimeFanout {
      override describe() {
        return { ...super.describe(), capabilities: { distributed: true, push: true } };
      }
    })();
    const waiting = waitForRunComputerLease(
      {
        bot: { findUnique },
        computer: { count: vi.fn(async () => (bot.computerId === "computer" ? 1 : 0)) },
        run: { updateMany: vi.fn(async () => ({ count: 1 })) },
      } as unknown as PrismaClient,
      { computerId: "computer", botId: "bot", runId: "run", workerId: "worker", runFence: 1 },
      new AbortController().signal,
      realtime,
    );
    const changed = expect(waiting).rejects.toThrow("computer changed");
    // The backoff reaches its 30 second backup by the eighth look, about a minute in.
    await vi.advanceTimersByTimeAsync(62_000);
    const looks = findUnique.mock.calls.length;
    bot.computerId = "replacement";
    bot.computerSwitching = false;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(findUnique).toHaveBeenCalledTimes(looks);
    await realtime.publish(computerLeaseTopic("computer"), "");
    await vi.advanceTimersByTimeAsync(0);
    await changed;
    expect(findUnique).toHaveBeenCalledTimes(looks + 1);
  } finally {
    vi.useRealTimers();
  }
});

it("starts its backoff over after a signalled look that still finds the computer busy", async () => {
  vi.useFakeTimers();
  try {
    const bot = { computerId: "computer", archivedAt: null, computerSwitching: true };
    const findUnique = vi.fn(async () => ({ ...bot }));
    const realtime = new (class extends InMemoryRealtimeFanout {
      override describe() {
        return { ...super.describe(), capabilities: { distributed: true, push: true } };
      }
    })();
    const waiting = waitForRunComputerLease(
      {
        bot: { findUnique },
        computer: { count: vi.fn(async () => (bot.computerId === "computer" ? 1 : 0)) },
        run: { updateMany: vi.fn(async () => ({ count: 1 })) },
      } as unknown as PrismaClient,
      { computerId: "computer", botId: "bot", runId: "run", workerId: "worker", runFence: 1 },
      new AbortController().signal,
      realtime,
    );
    const changed = expect(waiting).rejects.toThrow("computer changed");
    await vi.advanceTimersByTimeAsync(62_000);
    // Another waiter won the signalled look, so this one still finds the computer busy.
    await realtime.publish(computerLeaseTopic("computer"), "");
    await vi.advanceTimersByTimeAsync(0);
    bot.computerId = "replacement";
    bot.computerSwitching = false;
    await vi.advanceTimersByTimeAsync(250);
    await changed;
  } finally {
    vi.useRealTimers();
  }
});

describe("recoverAbandonedBoot", () => {
  const now = new Date("2026-01-01T12:10:00.000Z");
  const staleAt = new Date(now.getTime() - EXECUTION_LEASE_MS);
  const freshAt = new Date(now.getTime() - EXECUTION_LEASE_MS + 1);
  const baseComputer = {
    id: "computer-1",
    spaceId: "space-1",
    userId: "user-1",
    scope: "team",
    memberBotId: null,
    kind: "e2b",
    providerRef: "sandbox-1",
    state: "booting",
    maintenanceId: null,
    updatedAt: staleAt,
    homeRevision: "rev-1",
    homeRevisionAt: new Date("2026-01-01T11:00:00.000Z"),
    homeBackupPendingAt: null,
    homeSaveLimit: null,
    homeStorageRevision: "rev-1",
    homeDiskId: null,
    restorePending: false,
  };

  it("moves an abandoned Team booting computer to error and announces the failure", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const botFindMany = vi.fn().mockResolvedValue([{ id: "bot-1", thread: { id: "thread-1" } }]);
    const append = vi.fn().mockResolvedValue(undefined);
    const prisma = {
      computer: { updateMany },
      bot: { findMany: botFindMany },
    } as unknown as PrismaClient;

    await expect(
      recoverAbandonedBoot(
        { prisma, events: { append } as unknown as ThreadEvents },
        baseComputer,
        now,
      ),
    ).resolves.toBe(true);

    expect(updateMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        id: "computer-1",
        state: "booting",
        maintenanceId: null,
        updatedAt: staleAt,
        executionLeases: { none: { expiresAt: { gt: now } } },
      },
      data: {
        state: "error",
        updatedAt: now,
      },
    });
    expect(append).toHaveBeenCalledExactlyOnceWith({
      spaceId: "space-1",
      threadId: "thread-1",
      botId: "bot-1",
      type: "computer.status",
      payload: { status: "error" },
    });
  });

  it("marks restorePending only when the provider ref may hold a stale disk and original disk is not needed", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const prisma = { computer: { updateMany } } as unknown as PrismaClient;

    // Provider without refNamesLatestDisk and with a saved backup: next start must restore.
    await recoverAbandonedBoot({ prisma }, { ...baseComputer, kind: "fake" }, now);
    expect(updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ state: "error", restorePending: true }),
      }),
    );

    // Unsaved original disk must not set restorePending (would lose needsOriginalDisk).
    updateMany.mockClear();
    await recoverAbandonedBoot(
      { prisma },
      { ...baseComputer, kind: "fake", homeRevision: "empty", homeStorageRevision: null },
      now,
    );
    expect(updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: { state: "error", updatedAt: now },
      }),
    );
  });

  it("never touches fresh, maintenance-reserved, or live-leased booting computers", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 0 });
    const runFindFirst = vi.fn().mockResolvedValue({ id: "live-run" });
    const prisma = {
      computer: { updateMany },
      run: { findFirst: runFindFirst },
    } as unknown as PrismaClient;

    // Fresh claim (< BOOT_CLAIM_STALE_MS).
    await expect(
      recoverAbandonedBoot({ prisma }, { ...baseComputer, updatedAt: freshAt }, now),
    ).resolves.toBe(false);
    // Maintenance owns the row.
    await expect(
      recoverAbandonedBoot({ prisma }, { ...baseComputer, maintenanceId: "update-1" }, now),
    ).resolves.toBe(false);
    // Dedicated computer with a live heartbeating run lease.
    await expect(
      recoverAbandonedBoot({ prisma }, { ...baseComputer, scope: "dedicated" }, now),
    ).resolves.toBe(false);
    expect(runFindFirst).toHaveBeenCalledOnce();
    expect(updateMany).not.toHaveBeenCalled();

    // Dedicated computer without a live run lease reaches the atomic CAS.
    runFindFirst.mockResolvedValueOnce(null);
    updateMany.mockResolvedValueOnce({ count: 1 });
    await expect(
      recoverAbandonedBoot({ prisma }, { ...baseComputer, scope: "dedicated" }, now),
    ).resolves.toBe(true);
    expect(updateMany).toHaveBeenCalledOnce();
  });
});
