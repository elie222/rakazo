import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { createRouterClient, onError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import type {
  AdapterContext,
  ComputerRef,
  JobPublisher,
  PortableFile,
  SandboxStopOptions,
} from "@rakazo/adapter-kit";
import {
  SandboxDamagedError,
  SandboxRateLimitError,
  WorkspaceTooLargeError,
} from "@rakazo/adapter-kit";
import {
  ComputerRecoveryRequiredError,
  createIdleComputerSweeper,
  EXECUTION_LEASE_MS,
  FakeSandboxProvider,
  LocalAgentHomeStore,
  provisionComputer,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { DEFAULT_LOCAL_COMPUTER_RESOURCES } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  computerScopeKey,
  createDb,
  createThreadEvents,
  deploymentModelChangesScope,
  reconcileComputerRuns,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { handleRpcError } from "../rpc-errors.js";

const describePostgres =
  process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL ? describe : describe.skip;

const DAY_MS = 24 * 60 * 60 * 1000;

class FailingSandbox extends FakeSandboxProvider {
  saveError: Error | undefined;
  stopError: Error | undefined;
  onStop: (() => Promise<void> | void) | undefined;
  exported = vi.fn();
  stopped = vi.fn();

  override async *exportWorkspace(
    computer: ComputerRef,
    context: AdapterContext,
  ): AsyncIterable<PortableFile> {
    this.exported();
    if (this.saveError) throw this.saveError;
    yield* super.exportWorkspace(computer, context);
  }

  override async stop(
    computer: ComputerRef,
    context: AdapterContext,
    options?: SandboxStopOptions,
  ): Promise<void> {
    this.stopped(options);
    if (this.stopError) throw this.stopError;
    await this.onStop?.();
    await super.stop(computer, context);
  }
}

describePostgres("computer stop (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  let system: PrismaClient;
  let dataDir: string;
  const organizations: string[] = [];

  beforeAll(async () => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
    system = asSystem(prisma);
    dataDir = await mkdtemp(join(process.cwd(), ".computer-stop-test-"));
  });

  afterAll(async () => {
    if (prisma) {
      await system.computerRun.deleteMany({ where: { spaceId: { in: organizations } } });
      await system.organization.deleteMany({ where: { id: { in: organizations } } });
      await system.user.deleteMany({ where: { id: { in: organizations } } });
      await prisma.$disconnect();
      await db.pool.end();
    }
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  async function runningComputer() {
    const id = randomUUID();
    organizations.push(id);
    await system.user.create({
      data: { id, name: "Stop fixture", email: `${id}@example.test`, emailVerified: true },
    });
    await system.organization.create({
      data: { id, name: "Stop fixture", slug: id, createdAt: new Date() },
    });
    await system.space.create({ data: { id, organizationId: id, name: "Fixture" } });
    const computer = await system.computer.create({
      data: { spaceId: id, userId: id, scopeKey: id, homeKey: id, kind: "fake" },
    });
    const bot = await system.bot.create({
      data: { spaceId: id, userId: id, name: "Fixture", color: "test", computerId: computer.id },
    });
    const thread = await system.thread.create({
      data: { spaceId: id, userId: id, botId: bot.id },
    });
    const sandbox = new FailingSandbox();
    const enqueue = vi.fn<JobPublisher["enqueue"]>(async () => undefined);
    const jobs: JobPublisher = {
      enqueue,
      enqueueIn: vi.fn(),
      enqueueManyIn: vi.fn(),
      cancelIn: vi.fn(),
      cancel: vi.fn(),
      close: async () => undefined,
    };
    const events = createThreadEvents(prisma);
    const home = new LocalAgentHomeStore(dataDir);
    const actor: Actor = {
      spaceId: id,
      userId: id,
      email: `${id}@example.test`,
      isDeploymentOwner: false,
    };
    const boot = () =>
      runAsTenant(actor, () =>
        provisionComputer({ prisma, sandbox, home, jobs, events, dataDir }, computer.id, {
          ...actor,
          botId: bot.id,
          operationId: "fixture",
          traceId: "fixture",
          signal: new AbortController().signal,
        }),
      );
    await boot();
    // Runs once, right after Stop reads the bot and its computer.
    let afterRead: (() => Promise<unknown>) | undefined;
    // Runs once, right after force restart records the provider-confirmed stop.
    let afterStoppedWrite: (() => Promise<void>) | undefined;
    let onWakeLeaseRead: (() => void) | undefined;
    const reading = new Proxy(prisma, {
      get(target, key) {
        const value = Reflect.get(target, key);
        if (key === "computerExecutionLease") {
          return {
            ...value,
            findUnique: async (
              ...args: Parameters<typeof prisma.computerExecutionLease.findUnique>
            ) => {
              const row = await prisma.computerExecutionLease.findUnique(...args);
              if (row?.runId.startsWith("boot:") && row.expiresAt.getTime() > Date.now())
                onWakeLeaseRead?.();
              return row;
            },
          };
        }
        if (key === "bot") {
          return new Proxy(value, {
            get(bots, method) {
              const found = Reflect.get(bots, method);
              if (method !== "findFirst")
                return typeof found === "function" ? found.bind(bots) : found;
              return async (...args: unknown[]) => {
                const bot = await found.apply(bots, args);
                const hook = afterRead;
                afterRead = undefined;
                await hook?.();
                return bot;
              };
            },
          });
        }
        if (key === "computer") {
          return new Proxy(value, {
            get(computers, method) {
              const found = Reflect.get(computers, method);
              if (method !== "updateMany")
                return typeof found === "function" ? found.bind(computers) : found;
              return async (...args: unknown[]) => {
                const result = await found.apply(computers, args);
                const input = args[0] as { data?: Record<string, unknown> } | undefined;
                if (result?.count === 1 && input?.data?.state === "stopped") {
                  const hook = afterStoppedWrite;
                  afterStoppedWrite = undefined;
                  await hook?.();
                }
                return result;
              };
            },
          });
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const router = createRouter({
      prisma: reading,
      events,
      jobs,
      sandbox,
      home,
      dataDir,
      env: {},
    } as unknown as RouterDeps);
    const computerRequest = (path: string, json: Record<string, unknown>) =>
      new Request(`https://api.example.test/rpc/computer/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json }),
      });
    const stopHandler = new RPCHandler(router);
    const restartHandler = new RPCHandler(router, {
      clientInterceptors: [onError((error, { path }) => handleRpcError(error, path))],
    });
    const status = async () => {
      const response = await stopHandler.handle(computerRequest("status", { botId: bot.id }), {
        prefix: "/rpc",
        context: { actor },
      });
      const body = (await response.response?.json()) as { json?: { state: string } } | undefined;
      return body?.json;
    };
    const stop = async () =>
      (
        await stopHandler.handle(computerRequest("stop", { botId: bot.id }), {
          prefix: "/rpc",
          context: { actor },
        })
      ).response?.status;
    const restart = async (expectedComputerId: string | null = computer.id) =>
      (
        await restartHandler.handle(
          computerRequest("restart", {
            botId: bot.id,
            ...(expectedComputerId === null ? {} : { expectedComputerId }),
          }),
          { prefix: "/rpc", context: { actor } },
        )
      ).response?.status;
    const staleRead = (change: () => Promise<unknown>) => {
      afterRead = change;
    };
    const afterStopped = (change: () => Promise<void>) => {
      afterStoppedWrite = change;
    };
    return {
      id,
      bot,
      computer,
      thread,
      sandbox,
      enqueue,
      jobs,
      stop,
      status,
      restart,
      waitForWakeLeaseRead: () => {
        const read = deferred();
        onWakeLeaseRead = read.resolve;
        return read.promise;
      },
      wake: async () =>
        (
          await restartHandler.handle(computerRequest("boot", { botId: bot.id }), {
            prefix: "/rpc",
            context: { actor },
          })
        ).response?.status,
      screenUrl: async () =>
        (
          await restartHandler.handle(computerRequest("screenUrl", { botId: bot.id }), {
            prefix: "/rpc",
            context: { actor },
          })
        ).response?.status,
      boot,
      staleRead,
      afterStopped,
      router,
      actor,
      events,
    };
  }

  async function startRunningRun(input: {
    spaceId: string;
    userId: string;
    botId: string;
    threadId: string;
  }) {
    return system.run.create({
      data: {
        spaceId: input.spaceId,
        botId: input.botId,
        threadId: input.threadId,
        prompt: "Restart fixture",
        userId: input.userId,
        status: "running",
        trigger: "message",
        leaseOwner: "worker-1",
        leaseFence: 1,
        leaseExpiresAt: new Date(Date.now() + 60_000),
        computerUseStartedAt: new Date(),
      },
    });
  }

  it.each([
    { scenario: "confirmed", kind: "local-vm", status: 200 },
    { scenario: "failed", kind: "local-vm", status: 500 },
    { scenario: "superseded", kind: "local-vm", status: 200 },
    { scenario: "unidentified", kind: "local-vm", status: 200 },
    { scenario: "non-local", kind: "docker", status: 200 },
  ])(
    "only releases memory after a confirmed quarantined Stop ($scenario)",
    async ({ scenario, kind, status }) => {
      const { id, computer, sandbox, stop, staleRead, events } = await runningComputer();
      const where = { id: computer.id };
      const { providerRef } = await system.computer.update({
        where,
        data: {
          kind,
          state: "quarantined",
          localMemoryGb: 8,
          ...(scenario === "unidentified" ? { providerRef: null } : {}),
        },
      });
      if (scenario === "failed") sandbox.stopError = new Error("Stop failed");
      if (scenario === "superseded") {
        staleRead(() => system.computer.update({ where, data: { providerRef: "replacement-vm" } }));
      }
      const signals: [string, string, number | null][] = [];
      vi.spyOn(events, "publishSpaceChange").mockImplementation(async (scope, change) => {
        const row = await system.computer.findUniqueOrThrow({ where });
        signals.push([scope, change, row.localMemoryGb]);
      });

      expect(await stop()).toBe(status);
      expect(sandbox.stopped).toHaveBeenCalledTimes(providerRef ? 1 : 0);
      const confirmed = scenario === "confirmed";
      expect(await system.computer.findUniqueOrThrow({ where })).toMatchObject({
        state: "quarantined",
        providerRef: scenario === "superseded" ? "replacement-vm" : providerRef,
        localMemoryGb: confirmed ? null : 8,
      });
      expect(signals).toEqual(
        confirmed
          ? [
              [id, "computerUpdates", null],
              [deploymentModelChangesScope, "computerUpdates", null],
            ]
          : [],
      );
    },
  );

  it.each([
    { kind: "desktop", providerRef: "previous-host" },
    { kind: "local-vm", providerRef: null },
  ])("refuses Stop when the $kind reference cannot identify a retained VM", async (ref) => {
    const { computer, sandbox, stop } = await runningComputer();
    const retained = { ...ref, state: "error", localMemoryGb: 8 };
    await system.computer.update({ where: { id: computer.id }, data: retained });
    expect(await stop()).toBe(409);
    expect(sandbox.stopped).not.toHaveBeenCalled();
    expect(await system.computer.findUniqueOrThrow({ where: { id: computer.id } })).toMatchObject(
      retained,
    );
  });

  it.each([
    { kind: "fake", state: "error", recorded: 8, kept: 8 },
    { kind: "fake", state: "booting", recorded: 8, kept: 8 },
    { kind: "local-vm", state: "booting", recorded: 8, kept: 8 },
    // The previous release starts local VMs without recording their memory.
    {
      kind: "local-vm",
      state: "booting",
      recorded: null,
      kept: DEFAULT_LOCAL_COMPUTER_RESOURCES.memoryGb,
    },
  ])(
    "keeps the memory of a VM an interrupted $kind start left when Restart cannot reach its host ($state, $recorded GB)",
    async ({ kind, state, recorded, kept }) => {
      const { computer, sandbox, restart } = await runningComputer();
      const provision = vi.spyOn(sandbox, "provision");
      await system.computer.update({
        where: { id: computer.id },
        data: {
          kind,
          state,
          localMemoryGb: recorded,
          updatedAt: new Date(Date.now() - 60 * 60_000),
          ...(kind === "local-vm" ? { providerRef: null } : {}),
        },
      });

      expect(await restart()).toBe(409);

      expect(sandbox.stopped).not.toHaveBeenCalled();
      expect(provision).not.toHaveBeenCalled();
      expect(await system.computer.findUniqueOrThrow({ where: { id: computer.id } })).toMatchObject(
        {
          state: "error",
          localMemoryGb: kept,
        },
      );
    },
  );

  it("refuses a Team switch that would mark a computer started meanwhile as stopped", async () => {
    const { actor, bot, computer, router, staleRead } = await runningComputer();
    const where = { id: computer.id };
    await system.computer.update({
      where,
      data: {
        scopeKey: computerScopeKey({ ...actor, mode: "dedicated", botId: bot.id }),
        scope: "dedicated",
        kind: "local-vm",
        state: "stopped",
      },
    });
    const started = { state: "running", providerRef: "replacement-vm", localMemoryGb: 8 };
    staleRead(() => system.computer.update({ where, data: started }));
    const client = createRouterClient(router, { context: { actor } });

    await expect(client.bots.setComputer({ botId: bot.id, mode: "team" })).rejects.toThrow(
      "The computer is busy; try again in a moment.",
    );

    expect(await system.computer.findUniqueOrThrow({ where })).toMatchObject(started);
    expect(await system.bot.findUniqueOrThrow({ where: { id: bot.id } })).toMatchObject({
      computerId: computer.id,
      computerSwitching: false,
    });
  });

  it("refreshes the memory totals when a bot with its own local computer is deleted", async () => {
    const { actor, bot, computer, router, events } = await runningComputer();
    await system.computer.update({
      where: { id: computer.id },
      data: {
        scopeKey: computerScopeKey({ ...actor, mode: "dedicated", botId: bot.id }),
        scope: "dedicated",
        kind: "local-vm",
        localMemoryGb: 8,
      },
    });
    const publish = vi.spyOn(events, "publishSpaceChange");
    const client = createRouterClient(router, { context: { actor } });

    await client.bots.remove({ botId: bot.id });

    expect(await system.computer.findUnique({ where: { id: computer.id } })).toBeNull();
    expect(publish).toHaveBeenCalledWith(deploymentModelChangesScope, "computerUpdates");
  });

  it.each(["archive", "team"] as const)(
    "keeps a local VM reservation after failed cleanup when changing the bot (%s)",
    async (action) => {
      const { actor, bot, computer, router } = await runningComputer();
      await system.computer.update({
        where: { id: computer.id },
        data: {
          scopeKey: computerScopeKey({ ...actor, mode: "dedicated", botId: bot.id }),
          scope: "dedicated",
          kind: "local-vm",
          state: "error",
          localMemoryGb: 8,
        },
      });
      const client = createRouterClient(router, { context: { actor } });
      if (action === "archive") await client.bots.archive({ botId: bot.id });
      else await client.bots.setComputer({ botId: bot.id, mode: "team" });
      const saved = await system.computer.findUniqueOrThrow({ where: { id: computer.id } });
      expect(saved).toMatchObject({ state: "error", localMemoryGb: 8 });
      expect(saved.providerRef).toBeTruthy();
    },
  );

  it.each([
    { when: "its save fails", saveError: new Error("export failed"), stops: false },
    {
      when: "the provider puts its stop off",
      stopError: new SandboxRateLimitError({ retryAfterMs: DAY_MS }),
      stops: true,
    },
  ])("keeps a computer running, slept when idle and metered when $when", async (failure) => {
    const { computer, sandbox, enqueue, jobs, stop } = await runningComputer();
    sandbox.saveError = failure.saveError;
    sandbox.stopError = failure.stopError;
    enqueue.mockClear();
    const startedAt = Date.now();

    expect(await stop()).toBe(500);

    expect(sandbox.stopped).toHaveBeenCalledTimes(failure.stops ? 1 : 0);
    expect(await system.computer.findUniqueOrThrow({ where: { id: computer.id } })).toMatchObject({
      state: "running",
      providerRef: expect.any(String),
    });
    // Not before the provider said it takes requests again.
    const check = enqueue.mock.calls[0]?.[0];
    expect(check).toMatchObject({ name: "computer.sleep", payload: { computerId: computer.id } });
    expect((check?.availableAt?.getTime() ?? 0) >= startedAt + DAY_MS).toBe(failure.stops);
    await runAsSystem("test reconcile", () => reconcileComputerRuns(system));
    expect(
      await system.computerRun.count({ where: { computerId: computer.id, endedAt: null } }),
    ).toBe(1);
    enqueue.mockClear();
    await runAsSystem("test sweep", () => createIdleComputerSweeper({ prisma: system, jobs })());
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: "computer.sleep", payload: { computerId: computer.id } }),
    );
  });

  it.each([
    { from: "stopped", stopError: undefined, status: 200, state: "stopped" },
    { from: "suspended", stopError: new SandboxRateLimitError(), status: 500, state: "suspended" },
    {
      from: "suspended",
      stopError: new Error("Boat refused the stop"),
      status: 500,
      state: "error",
    },
  ])("stops a $from computer without waking it to save it (ends $state)", async (outcome) => {
    const { computer, sandbox, stop } = await runningComputer();
    await system.computer.update({ where: { id: computer.id }, data: { state: outcome.from } });
    sandbox.stopError = outcome.stopError;

    expect(await stop()).toBe(outcome.status);

    expect(sandbox.exported).not.toHaveBeenCalled();
    expect(sandbox.stopped).toHaveBeenCalledExactlyOnceWith({ keepUnsaved: true });
    expect(await system.computer.findUniqueOrThrow({ where: { id: computer.id } })).toMatchObject({
      state: outcome.state,
    });
  });

  it.each([
    { when: "damaged", saveError: new SandboxDamagedError(), restorePending: false, exports: 1 },
    { when: "half restored", saveError: undefined, restorePending: true, exports: 0 },
  ])("stops an errored $when computer that is still up", async (row) => {
    const { computer, sandbox, stop } = await runningComputer();
    await system.computer.update({
      where: { id: computer.id },
      data: { state: "error", restorePending: row.restorePending },
    });
    sandbox.saveError = row.saveError;

    expect(await stop()).toBe(200);

    expect(sandbox.exported).toHaveBeenCalledTimes(row.exports);
    expect(sandbox.stopped).toHaveBeenCalledExactlyOnceWith(
      row.saveError ? { discardUnsaved: true } : undefined,
    );
    expect(await system.computer.findUniqueOrThrow({ where: { id: computer.id } })).toMatchObject({
      state: "stopped",
    });
  });

  it("refuses a Stop whose computer started after it was read", async () => {
    const { computer, sandbox, stop, boot, staleRead } = await runningComputer();
    await system.computer.update({ where: { id: computer.id }, data: { state: "suspended" } });
    staleRead(boot);

    expect(await stop()).toBe(409);

    expect(sandbox.stopped).not.toHaveBeenCalled();
    expect(await system.computer.findUniqueOrThrow({ where: { id: computer.id } })).toMatchObject({
      state: "running",
    });
  });

  it.each([
    { backup: "no backup", saved: false, start: "needs recovery" },
    { backup: "a backup", saved: true, start: "succeeds" },
    { backup: "an outdated backup", saved: true, unsaved: true, start: "needs recovery" },
  ])("stops a lost computer with $backup, and the next start $start", async (row) => {
    const { computer, sandbox, stop, boot, staleRead } = await runningComputer();
    const stored = () => system.computer.findUniqueOrThrow({ where: { id: computer.id } });
    if (row.saved) {
      expect(await stop()).toBe(200);
      await boot();
    }
    const { providerRef } = await stored();
    sandbox.boxes.delete(providerRef!);
    sandbox.saveError = Object.assign(new Error("gone"), { name: "SandboxNotFoundError" });
    if (row.unsaved) {
      // A later save fails once Stop has read the computer.
      staleRead(() =>
        system.computer.update({
          where: { id: computer.id },
          data: { homeBackupPendingAt: new Date() },
        }),
      );
    }

    expect(await stop()).toBe(200);

    const recovers = row.start === "needs recovery";
    expect(await stored()).toMatchObject({
      state: "stopped",
      providerRef: recovers ? providerRef : null,
    });
    if (recovers) await expect(boot()).rejects.toThrow(ComputerRecoveryRequiredError);
    else await boot();
  });

  it("needs recovery when a backup is refused while a screen waits on a lost computer", async () => {
    const { computer, sandbox, stop, boot, screenUrl } = await runningComputer();
    const stored = () => system.computer.findUniqueOrThrow({ where: { id: computer.id } });
    expect(await stop()).toBe(200);
    await boot();
    const { providerRef } = await stored();
    const connecting = deferred();
    const answer = deferred();
    vi.spyOn(sandbox, "connectScreen").mockImplementation(async () => {
      connecting.resolve();
      await answer.promise;
      throw Object.assign(new Error("gone"), { name: "SandboxNotFoundError" });
    });
    const opened = screenUrl();
    await connecting.promise;
    sandbox.saveError = new WorkspaceTooLargeError("files");
    expect(await stop()).toBe(500);
    expect(await stored()).toMatchObject({ state: "running", homeSaveLimit: { limit: "files" } });
    sandbox.boxes.delete(providerRef!);
    answer.resolve();
    expect(await opened).toBe(200);

    expect(await stored()).toMatchObject({ state: "stopped", providerRef });
    await expect(boot()).rejects.toThrow(ComputerRecoveryRequiredError);
  });

  it("needs recovery when a backup is refused while Restart stops a lost computer", async () => {
    const { computer, sandbox, stop, boot, restart } = await runningComputer();
    const stored = () => system.computer.findUniqueOrThrow({ where: { id: computer.id } });
    expect(await stop()).toBe(200);
    await boot();
    const { providerRef } = await stored();
    const gone = Object.assign(new Error("gone"), { name: "SandboxNotFoundError" });
    const refusal = {
      limit: "files",
      maxBytes: 100,
      maxFiles: 1,
      generation: (await stored()).screenGeneration,
      revision: (await stored()).homeRevision,
      savedAt: (await stored()).homeRevisionAt?.getTime() ?? null,
      diskUsedBytes: null,
      attemptedAt: Date.now(),
      retryAt: Date.now() + 60_000,
    };
    sandbox.onStop = async () => {
      // A concurrent backup is refused after Restart read the computer and claimed suspending.
      await system.$executeRaw`
        UPDATE "computers"
        SET "homeSaveLimit" = ${JSON.stringify(refusal)}::jsonb
        WHERE id = ${computer.id}
      `;
      sandbox.boxes.delete(providerRef!);
      throw gone;
    };

    expect(await restart(computer.id)).not.toBe(200);
    expect(await stored()).toMatchObject({ providerRef });
    await expect(boot()).rejects.toThrow(ComputerRecoveryRequiredError);
  });

  it.each([
    { when: "without the computer it saw", target: null, status: 400 },
    { when: "for a computer that replaced it", target: randomUUID(), status: 409 },
  ])("refuses Restart $when before stopping the running guest", async ({ target, status }) => {
    const { computer, sandbox, restart } = await runningComputer();
    const before = await system.computer.findUniqueOrThrow({ where: { id: computer.id } });
    const box = sandbox.boxes.get(before.providerRef!);
    expect(box?.running).toBe(true);

    expect(await restart(target)).toBe(status);

    expect(sandbox.stopped).not.toHaveBeenCalled();
    expect(box?.running).toBe(true);
    const after = await system.computer.findUniqueOrThrow({ where: { id: computer.id } });
    expect(after).toMatchObject({
      state: "running",
      providerRef: before.providerRef,
    });
    expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
  });

  it("does not overwrite or boot a computer another claimant took during Restart's stop", async () => {
    const { computer, sandbox, restart } = await runningComputer();
    const provision = vi.spyOn(sandbox, "provision");
    const before = await system.computer.findUniqueOrThrow({ where: { id: computer.id } });
    let newerStamp: Date | undefined;
    sandbox.onStop = async () => {
      const claimed = await system.computer.findUniqueOrThrow({ where: { id: computer.id } });
      newerStamp = new Date(claimed.updatedAt.getTime() + 1_000);
      await system.computer.update({
        where: { id: computer.id },
        data: {
          state: "suspending",
          updatedAt: newerStamp,
          controlFence: { increment: 1 },
        },
      });
    };

    expect(await restart()).toBe(409);

    expect(newerStamp).toBeDefined();
    expect(sandbox.stopped).toHaveBeenCalledOnce();
    expect(provision).not.toHaveBeenCalled();
    expect(sandbox.boxes.get(before.providerRef!)?.running).toBe(false);
    const after = await system.computer.findUniqueOrThrow({ where: { id: computer.id } });
    expect(after).toMatchObject({
      state: "suspending",
      kind: before.kind,
      providerRef: before.providerRef,
      controlFence: before.controlFence + 2,
    });
    expect(after.updatedAt.getTime()).toBe(newerStamp!.getTime());
  });

  it("finishes Restart when metadata writes advance the computer stamp during the provider stop", async () => {
    const { computer, sandbox, restart } = await runningComputer();
    const provision = vi.spyOn(sandbox, "provision");
    sandbox.onStop = async () => {
      const claimed = await system.computer.findUniqueOrThrow({ where: { id: computer.id } });
      expect(claimed.state).toBe("suspending");
      // Model the stamp from a concurrent workspace save without relying on wall-clock timing.
      await system.computer.update({
        where: { id: computer.id },
        data: {
          homeRevision: "rev-during-stop",
          updatedAt: new Date(claimed.updatedAt.getTime() + 1_000),
        },
      });
    };

    expect(await restart()).toBe(200);
    expect(sandbox.stopped).toHaveBeenCalledOnce();
    expect(provision).toHaveBeenCalled();
    const after = await system.computer.findUniqueOrThrow({ where: { id: computer.id } });
    expect(after).toMatchObject({
      state: "running",
      homeRevision: "rev-during-stop",
    });
  });

  it("refuses Restart before changing state, leases or the provider for a memory-preserving kind", async () => {
    const { bot, computer, sandbox, restart } = await runningComputer();
    await system.computer.update({ where: { id: computer.id }, data: { kind: "instabox" } });
    const lease = await system.computerExecutionLease.create({
      data: {
        computerId: computer.id,
        botId: bot.id,
        runId: randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const provision = vi.spyOn(sandbox, "provision");
    const before = await system.computer.findUniqueOrThrow({ where: { id: computer.id } });

    expect(await restart()).toBe(400);

    expect(sandbox.stopped).not.toHaveBeenCalled();
    expect(provision).not.toHaveBeenCalled();
    const after = await system.computer.findUniqueOrThrow({ where: { id: computer.id } });
    expect(after).toMatchObject({
      state: before.state,
      kind: "instabox",
      providerRef: before.providerRef,
    });
    expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
    const afterLease = await system.computerExecutionLease.findUniqueOrThrow({
      where: { computerId_botId: { computerId: computer.id, botId: bot.id } },
    });
    expect(afterLease.expiresAt.getTime()).toBe(lease.expiresAt.getTime());
    expect(afterLease.updatedAt.getTime()).toBe(lease.updatedAt.getTime());
    expect(afterLease.fence).toBe(lease.fence);
  });

  it.each([
    { chat: "a private chat", conversationMode: "private", status: 200, state: "stopped" },
    { chat: "a shared chat", conversationMode: "shared", status: 409, state: "running" },
  ])("lets Stop pass another bot's run in $chat only when that chat is private", async (row) => {
    const { id, computer, stop } = await runningComputer();
    const other = await system.bot.create({
      data: {
        spaceId: id,
        userId: id,
        name: "Other",
        color: "test",
        computerId: computer.id,
        conversationMode: row.conversationMode,
      },
    });
    const thread = await system.thread.create({
      data:
        row.conversationMode === "private"
          ? { spaceId: id, userId: id, memberBotId: other.id, memberUserId: id }
          : { spaceId: id, userId: id, botId: other.id },
    });
    await system.run.create({
      data: {
        spaceId: id,
        botId: other.id,
        threadId: thread.id,
        prompt: "Hi",
        userId: id,
        status: "running",
        trigger: "message",
      },
    });

    expect(await stop()).toBe(row.status);

    expect(await system.computer.findUniqueOrThrow({ where: { id: computer.id } })).toMatchObject({
      state: row.state,
    });
  });

  it("succeeds without a second boot when this bot's live run takes the lease during the stop", async () => {
    const { id, bot, computer, thread, sandbox, restart, afterStopped } = await runningComputer();
    const run = await startRunningRun({
      spaceId: id,
      userId: id,
      botId: bot.id,
      threadId: thread.id,
    });
    const provision = vi.spyOn(sandbox, "provision");
    sandbox.onStop = async () => {
      await system.computerExecutionLease.create({
        data: {
          computerId: computer.id,
          botId: bot.id,
          runId: run.id,
          fence: 1,
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
    };
    // The live run claims the replacement boot after the stop is recorded, before the manual boot.
    afterStopped(async () => {
      const stopped = await system.computer.findUniqueOrThrow({ where: { id: computer.id } });
      await system.computer.update({
        where: { id: computer.id },
        data: { state: "booting", updatedAt: new Date(stopped.updatedAt.getTime() + 1_000) },
      });
    });

    expect(await restart()).toBe(200);

    expect(sandbox.stopped).toHaveBeenCalledOnce();
    expect(provision).not.toHaveBeenCalled();
    expect(await system.computer.findUniqueOrThrow({ where: { id: computer.id } })).toMatchObject({
      state: "booting",
    });
    expect(
      await system.computerExecutionLease.findUniqueOrThrow({
        where: { computerId_botId: { computerId: computer.id, botId: bot.id } },
      }),
    ).toMatchObject({ runId: run.id, fence: 1 });
  });

  it("answers two overlapping manual wakes with one provision", async () => {
    const { stop, sandbox, wake, waitForWakeLeaseRead } = await runningComputer();
    expect(await stop()).toBe(200);
    const started = deferred();
    const provision = sandbox.provision.bind(sandbox);
    const starts = vi.spyOn(sandbox, "provision").mockImplementation(async (...args) => {
      const leaseRead = waitForWakeLeaseRead();
      started.resolve();
      await leaseRead;
      return provision(...args);
    });
    const first = wake();
    await started.promise;
    expect(await Promise.all([first, wake()])).toEqual([200, 200]);
    expect(starts).toHaveBeenCalledOnce();
  });

  it.each(["manual", "other bot"] as const)(
    "still refuses a restart whose replacement boot meets a %s lease",
    async (holder) => {
      const { id, bot, computer, sandbox, restart } = await runningComputer();
      const provision = vi.spyOn(sandbox, "provision");
      const manualRunId = `boot:${randomUUID()}`;
      sandbox.onStop = async () => {
        let runId = manualRunId;
        if (holder === "other bot") {
          const other = await system.bot.create({
            data: {
              spaceId: id,
              userId: id,
              name: "Other",
              color: "test",
              computerId: computer.id,
            },
          });
          const thread = await system.thread.create({
            data: { spaceId: id, userId: id, botId: other.id },
          });
          const run = await startRunningRun({
            spaceId: id,
            userId: id,
            botId: other.id,
            threadId: thread.id,
          });
          runId = run.id;
        }
        await system.computerExecutionLease.create({
          data: {
            computerId: computer.id,
            botId: bot.id,
            runId,
            fence: 1,
            expiresAt: new Date(Date.now() + 60_000),
          },
        });
      };

      expect(await restart()).toBe(409);

      expect(sandbox.stopped).toHaveBeenCalledOnce();
      expect(provision).not.toHaveBeenCalled();
      expect(await system.computer.findUniqueOrThrow({ where: { id: computer.id } })).toMatchObject(
        { state: "stopped" },
      );
    },
  );

  it.each([
    { kind: "fake", localMemoryGb: null },
    { kind: "local-vm", localMemoryGb: 8 },
  ])(
    "keeps the legacy $kind charge on a failed Stop after a provider switch",
    async ({ kind, localMemoryGb }) => {
      const { computer, sandbox, stop } = await runningComputer();
      await system.computer.update({
        where: { id: computer.id },
        data: { kind, localMemoryGb: null },
      });
      const descriptor = sandbox.describe();
      const sized = {
        ...descriptor,
        id: kind,
        capabilities: { ...descriptor.capabilities, localSizing: { memoryGb: 7.5, cpus: 2 } },
      };
      vi.spyOn(sandbox, "describe").mockImplementation((source?: "primary") =>
        source === "primary" ? sized : descriptor,
      );
      sandbox.stopError = new Error("Boat refused the stop");

      expect(await stop()).toBe(500);

      expect(sandbox.stopped).toHaveBeenCalledOnce();
      expect(await system.computer.findUniqueOrThrow({ where: { id: computer.id } })).toMatchObject(
        {
          state: "error",
          localMemoryGb,
        },
      );
    },
  );

  it("does not cancel an in-flight start when screenUrl hits a gone machine during boot", async () => {
    const { computer, sandbox, boot, screenUrl } = await runningComputer();
    const initial = await system.computer.findUniqueOrThrow({ where: { id: computer.id } });
    // Simulate a saved workspace whose provider machine disappeared before a replacement start.
    await system.computer.update({
      where: { id: computer.id },
      data: { homeRevision: "rev-1", homeRevisionAt: new Date() },
    });
    const provisionStarted = deferred();
    const releaseProvision = deferred();
    const realProvision = sandbox.provision.bind(sandbox);
    vi.spyOn(sandbox, "isRunning").mockResolvedValue(false);
    vi.spyOn(sandbox, "provision").mockImplementation(async (...args) => {
      provisionStarted.resolve();
      await releaseProvision.promise;
      return realProvision(...args);
    });
    vi.spyOn(sandbox, "connectScreen").mockRejectedValueOnce(
      Object.assign(new Error("Sandbox gone"), { name: "SandboxNotFoundError" }),
    );

    const starting = boot();
    await provisionStarted.promise;

    expect(await screenUrl()).toBe(200);
    expect(await system.computer.findUniqueOrThrow({ where: { id: computer.id } })).toMatchObject({
      state: "booting",
      providerRef: initial.providerRef,
    });

    releaseProvision.resolve();
    const provisioned = await starting;
    expect(await system.computer.findUniqueOrThrow({ where: { id: computer.id } })).toMatchObject({
      state: "running",
      providerRef: provisioned.providerRef,
    });
  });

  it("does not stop a running replacement when an earlier screenUrl answers gone for the same ref", async () => {
    const { bot, computer, sandbox, boot, screenUrl } = await runningComputer();
    await system.computer.update({
      where: { id: computer.id },
      data: { homeRevision: "rev-1", homeRevisionAt: new Date() },
    });
    const initial = await system.computer.findUniqueOrThrow({ where: { id: computer.id } });
    const screenEntered = deferred();
    const finishScreen = deferred();
    vi.spyOn(sandbox, "connectScreen").mockImplementationOnce(async () => {
      screenEntered.resolve();
      await finishScreen.promise;
      throw Object.assign(new Error("Sandbox gone"), { name: "SandboxNotFoundError" });
    });

    const staleScreen = screenUrl();
    await screenEntered.promise;

    // A start replaces the lost machine while keeping the same provider reference.
    vi.spyOn(sandbox, "isRunning").mockResolvedValueOnce(false);
    vi.spyOn(sandbox, "provision").mockResolvedValueOnce({
      id: initial.providerRef!,
      botId: bot.id,
      kind: initial.kind,
      providerRef: initial.providerRef!,
      fresh: true,
    });
    await boot();
    const replaced = await system.computer.findUniqueOrThrow({ where: { id: computer.id } });
    expect(replaced).toMatchObject({ state: "running", providerRef: initial.providerRef });
    expect(replaced.screenGeneration).toBeGreaterThan(initial.screenGeneration);

    finishScreen.resolve();
    expect(await staleScreen).toBe(200);

    expect(await system.computer.findUniqueOrThrow({ where: { id: computer.id } })).toMatchObject({
      state: "running",
      providerRef: initial.providerRef,
      screenGeneration: replaced.screenGeneration,
    });
  });

  it("recovers an abandoned booting computer to error on status read so it can be started again", async () => {
    const { computer, status, wake } = await runningComputer();
    await system.computer.update({
      where: { id: computer.id },
      data: {
        state: "booting",
        providerRef: null,
        maintenanceId: null,
        updatedAt: new Date(Date.now() - EXECUTION_LEASE_MS - 1_000),
      },
    });

    expect(await status()).toMatchObject({ state: "error" });
    expect(await system.computer.findUniqueOrThrow({ where: { id: computer.id } })).toMatchObject({
      state: "error",
    });

    expect(await wake()).toBe(200);
    expect(await system.computer.findUniqueOrThrow({ where: { id: computer.id } })).toMatchObject({
      state: "running",
    });
  });
});
