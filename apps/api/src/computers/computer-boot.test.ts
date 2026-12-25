import { onError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { SandboxDamagedError, SandboxRateLimitError } from "@rakazo/adapter-kit";
import type * as Adapters from "@rakazo/adapters";
import {
  ComputerBusyError,
  ComputerRecoveryRequiredError,
  InMemoryRealtimeFanout,
  RemoteDiskAgentHomeStore,
  SandboxPausedError,
  screenLeaseIdForRun,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import { computerLeaseTopic, PRIVATE_CHAT_COMPUTER_OFF, Prisma } from "@rakazo/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { handleRpcError } from "../rpc-errors.js";
import { acquireBootLease, recordUnavailableSandbox } from "./computer-control.js";

const lifecycle = vi.hoisted(() => ({
  realAcquire: undefined as typeof Adapters.acquireComputerExecutionLease | undefined,
  acquireComputerExecutionLease: vi.fn(),
  provisionComputer: vi.fn(),
  releaseComputerExecutionLease: vi.fn(),
}));

vi.mock("@rakazo/adapters", async (original) => {
  const adapters = await original<typeof Adapters>();
  lifecycle.realAcquire = adapters.acquireComputerExecutionLease;
  return {
    ...adapters,
    acquireComputerExecutionLease: lifecycle.acquireComputerExecutionLease,
    provisionComputer: lifecycle.provisionComputer,
    releaseComputerExecutionLease: lifecycle.releaseComputerExecutionLease,
  };
});

const actor = {
  spaceId: "workspace-1",
  userId: "user-1",
  email: "user@example.test",
  isDeploymentOwner: true,
} satisfies Actor;

type PublishSpaceChange = NonNullable<RouterDeps["events"]["publishSpaceChange"]>;

function routerDeps(prisma: PrismaClient, publishSpaceChange: PublishSpaceChange = vi.fn()) {
  return {
    // The same client the test asserts on, reading its Space as not paused.
    prisma: Object.assign(prisma, { space: { findUnique: vi.fn(async () => null) } }),
    jobs: { enqueue: vi.fn(async () => undefined) },
    events: { publishSpaceChange },
    env: {
      defaultProvider: "fake",
      defaultModel: "fake-model",
      webOrigin: "https://web.example.test",
      screenProxySecret: "fake-test-secret",
      sandboxProvider: "fake",
    },
    dataDir: "/tmp/rakazo-router-test",
  } as unknown as RouterDeps;
}

async function boot(
  prisma: PrismaClient,
  publishSpaceChange?: PublishSpaceChange,
  sandbox?: RouterDeps["sandbox"],
) {
  const handler = new RPCHandler(
    createRouter({ ...routerDeps(prisma, publishSpaceChange), ...(sandbox && { sandbox }) }),
    {
      clientInterceptors: [onError((error, { path }) => handleRpcError(error, path))],
    },
  );
  const { response } = await handler.handle(
    new Request("https://api.example.test/rpc/computer/boot", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ json: { botId: "bot-1" } }),
    }),
    { prefix: "/rpc", context: { actor } },
  );
  return response;
}

const stoppedBot = {
  id: "bot-1",
  thread: { id: "thread-1" },
  computer: { id: "computer-1", state: "stopped", providerRef: null, scope: "team" },
};

beforeEach(() => {
  lifecycle.acquireComputerExecutionLease.mockReset().mockResolvedValue(null);
  lifecycle.provisionComputer.mockReset();
  lifecycle.releaseComputerExecutionLease.mockReset();
});

describe("computer boot", () => {
  it.each([
    { scenario: "paused", starts: 1 },
    { scenario: "probe limited", starts: 0 },
    { scenario: "probe timeout", starts: 0 },
    { scenario: "resumed elsewhere", starts: 0 },
    { scenario: "heartbeat while paused", starts: 1 },
  ])(
    "starts a dedicated computer only on a confirmed pause ($scenario)",
    async ({ scenario, starts }) => {
      lifecycle.provisionComputer.mockRejectedValue(new Error("stop after the lease"));
      const computer = {
        ...stoppedBot.computer,
        state: "running",
        scope: "dedicated",
        kind: "instabox",
        providerRef: "box",
        controlHolder: "none",
        homeRevision: "empty",
        homeKey: "home",
        updatedAt: new Date(),
      };
      const changed = scenario === "resumed elsewhere" || scenario === "heartbeat while paused";
      const probe = vi
        .fn()
        .mockResolvedValueOnce(true)
        .mockResolvedValue(scenario !== "resumed elsewhere");
      if (scenario === "probe limited")
        probe.mockReset().mockRejectedValue(new SandboxRateLimitError());
      const prisma = {
        spaceMember: { count: vi.fn(async () => 1) },
        bot: { findFirst: vi.fn().mockResolvedValue({ ...stoppedBot, computer }) },
        run: { findFirst: vi.fn(async () => null) },
        computerExecutionLease: { findUnique: vi.fn(async () => null) },
        computer: {
          findFirst: vi.fn(async () => null),
          findUnique: vi.fn(async () => null),
          updateMany: vi
            .fn()
            .mockResolvedValueOnce({ count: changed ? 0 : 1 })
            .mockResolvedValue({ count: 1 }),
        },
        $executeRaw: vi.fn(),
      } as unknown as PrismaClient;
      const deadline = new AbortController();
      const original = AbortSignal.timeout.bind(AbortSignal);
      const timeout = vi.spyOn(AbortSignal, "timeout");
      if (scenario === "probe timeout") {
        timeout.mockImplementation((ms) => (ms === 15_000 ? deadline.signal : original(ms)));
        probe.mockReset().mockImplementation(() => {
          deadline.abort();
          return deferred<boolean>().promise;
        });
      }
      const response = await boot(prisma, undefined, {
        isStopped: probe,
      } as unknown as RouterDeps["sandbox"]).finally(() => timeout.mockRestore());
      if (!starts) expect(response?.status).toBe(200);
      expect(probe).toHaveBeenCalledTimes(changed ? 2 : 1);
      expect(lifecycle.provisionComputer).toHaveBeenCalledTimes(starts);
      if (!starts && !changed) expect(prisma.computer.updateMany).not.toHaveBeenCalled();
    },
  );

  it("preserves the paused machine and control lease and ignores a stale screen failure", async () => {
    const updateMany = vi
      .fn()
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    const prisma = { computer: { updateMany }, $executeRaw: vi.fn() };
    const publishSpaceChange = vi.fn();
    const deps = routerDeps(prisma as unknown as PrismaClient, publishSpaceChange);
    const computer = {
      id: "computer-1",
      homeKey: "home",
      kind: "local-vm",
      state: "running",
      screenGeneration: 2,
      providerRef: "box",
      runningSince: new Date(),
      spaceId: actor.spaceId,
      controlLeaseId: null,
      updatedAt: new Date(),
    };
    const error = new SandboxPausedError("paused");
    await recordUnavailableSandbox(deps, computer, error);
    expect(publishSpaceChange).toHaveBeenCalledWith(actor.spaceId, "computerUpdates");
    publishSpaceChange.mockClear();
    expect(updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: computer.id,
        kind: "local-vm",
        state: "running",
        screenGeneration: 2,
        providerRef: "box",
        homeDiskMountTokenId: null,
        updatedAt: computer.updatedAt,
      }),
      data: expect.objectContaining({
        state: "suspended",
        runningSince: null,
        controlHolder: "none",
        controlLeaseId: null,
      }),
    });
    await recordUnavailableSandbox(deps, computer, error);
    expect(publishSpaceChange).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it("ignores a gone sandbox read while booting and fences running gone updates by screenGeneration", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 0 });
    const end = vi.fn();
    const deps = routerDeps({
      computer: { updateMany, findUnique: vi.fn().mockResolvedValue(null) },
      $executeRaw: end,
    } as unknown as PrismaClient);
    const base = {
      id: "computer-1",
      homeKey: "home",
      kind: "fake",
      providerRef: "box",
      screenGeneration: 3,
      runningSince: new Date(),
      spaceId: actor.spaceId,
      controlLeaseId: null,
      updatedAt: new Date(),
    };

    const gone = () => Object.assign(new Error("Sandbox gone"), { name: "SandboxNotFoundError" });

    expect(await recordUnavailableSandbox(deps, { ...base, state: "booting" }, gone())).toBe(
      "stale",
    );
    expect(updateMany).not.toHaveBeenCalled();
    expect(end).not.toHaveBeenCalled();

    expect(await recordUnavailableSandbox(deps, { ...base, state: "running" }, gone())).toBe(
      "stale",
    );
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: base.id,
        providerRef: "box",
        kind: "fake",
        state: "running",
        screenGeneration: 3,
        maintenanceId: null,
      },
      data: expect.objectContaining({
        state: "stopped",
      }),
    });
    expect(end).not.toHaveBeenCalled();
  });

  it("ends screen access on a mounted pause and keeps the lease for resume", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const end = vi.fn();
    const deps = routerDeps({
      computer: { updateMany },
      $executeRaw: end,
    } as unknown as PrismaClient);
    const home = new RemoteDiskAgentHomeStore(
      "/tmp/rakazo-router-test",
      { describe: () => ({ id: "test" }) } as never,
      { load: async () => ({ provider: "test", mountTokenId: "active" }) } as never,
    );
    const draftRecordingsOfLease = vi.fn();
    Object.assign(deps.events, { draftRecordingsOfLease });
    for (const runningSince of [new Date(), null])
      await recordUnavailableSandbox(
        { ...deps, home },
        {
          id: "computer-1",
          homeKey: "home",
          kind: "fake",
          state: "running",
          screenGeneration: 1,
          providerRef: "box",
          updatedAt: new Date(),
          runningSince,
          spaceId: actor.spaceId,
          controlLeaseId: "lease",
        },
        new SandboxPausedError("paused"),
      );
    expect(updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ homeDiskMountTokenId: "active", controlLeaseId: "lease" }),
      data: {
        state: "suspended",
        runningSince: null,
        controlHolder: "none",
        controlLeaseExpiresAt: new Date(0),
      },
    });
    expect(draftRecordingsOfLease).toHaveBeenCalledWith({
      spaceId: actor.spaceId,
      leaseId: "lease",
    });
    expect(end).toHaveBeenCalledOnce();
  });

  it("refuses a private chat's computer routes when the bot's computer is on someone's own machine", async () => {
    const thread = { id: "member-chat", memberBotId: stoppedBot.id };
    const prisma = {
      bot: {
        findFirst: vi.fn().mockResolvedValue({
          ...stoppedBot,
          conversationMode: "private",
          computer: { ...stoppedBot.computer, kind: "desktop" },
        }),
      },
      thread: {
        findMany: vi.fn().mockResolvedValue([thread]),
        findUniqueOrThrow: vi.fn().mockResolvedValue(thread),
      },
    } as unknown as PrismaClient;
    const handler = new RPCHandler(createRouter(routerDeps(prisma)), {
      clientInterceptors: [onError((error, { path }) => handleRpcError(error, path))],
    });
    for (const route of [
      "boot",
      "stop",
      "recover",
      "reset",
      "update",
      "restoreHomeVersion",
      "files",
      "readFile",
      "downloadFile",
      "uploadFile",
      "commands",
      "terminalUrl",
      "screenUrl",
      "preview",
      "input",
      "heartbeat",
    ]) {
      const { response } = await handler.handle(
        new Request(`https://api.example.test/rpc/computer/${route}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            json: {
              botId: stoppedBot.id,
              versionId: "version",
              path: "/file",
              contentBase64: "",
              kind: "key",
              payload: {},
            },
          }),
        }),
        { prefix: "/rpc", context: { actor } },
      );
      expect(await response?.json(), route).toMatchObject({
        json: { code: "BAD_REQUEST", message: PRIVATE_CHAT_COMPUTER_OFF },
      });
    }
  });

  it.each([false, true])("uses claimless lease acquisition when busy=%s", async (busy) => {
    lifecycle.acquireComputerExecutionLease.mockImplementation(lifecycle.realAcquire!);
    lifecycle.provisionComputer.mockRejectedValue(new Error("stop after the lease"));
    const tx = {
      computer: { findUniqueOrThrow: vi.fn().mockResolvedValue(stoppedBot.computer) },
      computerExecutionLease: {
        updateManyAndReturn: vi.fn().mockResolvedValue([]),
        create: busy
          ? vi.fn().mockRejectedValue(Object.assign(new Error("unique"), { code: "P2002" }))
          : vi.fn().mockResolvedValue({ fence: 1 }),
        findUnique: vi.fn().mockResolvedValue({
          runId: "run-1",
          expiresAt: new Date(Date.now() + 60_000),
        }),
      },
      run: { findUnique: vi.fn().mockResolvedValue({ status: "running" }) },
    };
    const prisma = {
      spaceMember: { count: vi.fn(async () => 1) },
      ...tx,
      bot: { findFirst: vi.fn().mockResolvedValue(stoppedBot) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    const response = await boot(prisma);

    expect(tx.computerExecutionLease.updateManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          computerId: "computer-1",
          botId: "bot-1",
          OR: [{ expiresAt: { lt: expect.any(Date) } }],
        },
      }),
    );
    if (busy) {
      expect(response?.status).toBe(409);
      expect(lifecycle.provisionComputer).not.toHaveBeenCalled();
    } else {
      expect(lifecycle.provisionComputer).toHaveBeenCalledOnce();
      expect(lifecycle.releaseComputerExecutionLease).toHaveBeenCalledWith(
        prisma,
        expect.objectContaining({ runId: expect.stringMatching(/^boot:/), fence: 1 }),
      );
    }
  });

  it("waits for a finished run to let go of the computer", async () => {
    lifecycle.acquireComputerExecutionLease
      .mockRejectedValueOnce(new ComputerBusyError())
      .mockResolvedValueOnce(null);
    lifecycle.provisionComputer.mockRejectedValue(new Error("stop after the lease"));
    const prisma = {
      spaceMember: { count: vi.fn(async () => 1) },
      bot: { findFirst: vi.fn().mockResolvedValue(stoppedBot) },
      computerExecutionLease: {
        findUnique: vi.fn().mockResolvedValue({
          runId: "run-1",
          expiresAt: new Date(Date.now() + 60_000),
        }),
      },
      run: { findUnique: vi.fn().mockResolvedValue({ status: "completed" }) },
    } as unknown as PrismaClient;

    await boot(prisma);

    expect(prisma.computerExecutionLease.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { computerId_botId: { computerId: "computer-1", botId: "bot-1" } },
      }),
    );
    expect(lifecycle.acquireComputerExecutionLease).toHaveBeenCalledTimes(2);
    expect(lifecycle.provisionComputer).toHaveBeenCalledOnce();
  });

  it.for(["signal", "missed", "timeout"] as const)(
    "waits for a slow manual wake with a %s outcome",
    async (outcome, { onTestFinished }) => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      lifecycle.acquireComputerExecutionLease.mockRejectedValue(new ComputerBusyError());
      const lease = { runId: "boot:original", fence: 1, expiresAt: new Date(Date.now() + 60_000) };
      const findUnique = vi.fn(async () => ({ ...lease }));
      const prisma = { computerExecutionLease: { findUnique } } as unknown as PrismaClient;
      const realtime = new InMemoryRealtimeFanout();
      const result = acquireBootLease(
        { prisma, realtime },
        { computerId: "computer-1", botId: "bot-1", runId: "boot:second" },
      );
      await vi.advanceTimersByTimeAsync(6500);
      if (outcome === "timeout") {
        const rejected = expect(result).rejects.toBeInstanceOf(ComputerBusyError);
        await vi.advanceTimersByTimeAsync(24000);
        await rejected;
      } else {
        lease.expiresAt = new Date(0);
        if (outcome === "signal") await realtime.publish(computerLeaseTopic("computer-1"), "");
        else await vi.advanceTimersByTimeAsync(1000);
        await expect(result).resolves.toBe("joined");
      }
      expect(lifecycle.acquireComputerExecutionLease).toHaveBeenCalledOnce();
    },
  );

  it("does not follow a replacement lease when a manual wake loses ownership", async () => {
    lifecycle.acquireComputerExecutionLease.mockRejectedValue(new ComputerBusyError());
    const lease = { runId: "boot:original", fence: 1, expiresAt: new Date(Date.now() + 60_000) };
    const prisma = {
      spaceMember: { count: vi.fn(async () => 1) },
      bot: { findFirst: vi.fn().mockResolvedValue(stoppedBot) },
      computerExecutionLease: {
        findUnique: vi
          .fn()
          .mockResolvedValueOnce(lease)
          .mockResolvedValue({ ...lease, fence: 2, expiresAt: new Date(0) }),
      },
    } as unknown as PrismaClient;

    expect((await boot(prisma))?.status).toBe(409);
    expect(lifecycle.provisionComputer).not.toHaveBeenCalled();
    expect(lifecycle.releaseComputerExecutionLease).not.toHaveBeenCalled();
  });

  it("still refuses a boot while the run is going", async () => {
    lifecycle.acquireComputerExecutionLease.mockRejectedValue(new ComputerBusyError());
    const prisma = {
      spaceMember: { count: vi.fn(async () => 1) },
      bot: { findFirst: vi.fn().mockResolvedValue(stoppedBot) },
      computerExecutionLease: {
        findUnique: vi.fn().mockResolvedValue({
          runId: "run-1",
          expiresAt: new Date(Date.now() + 60_000),
        }),
      },
      run: { findUnique: vi.fn().mockResolvedValue({ status: "running" }) },
    } as unknown as PrismaClient;

    const response = await boot(prisma);

    expect(response?.status).toBe(409);
    expect(lifecycle.acquireComputerExecutionLease).toHaveBeenCalledOnce();
    expect(lifecycle.provisionComputer).not.toHaveBeenCalled();
  });

  it("wakes the computer under the lease its bot's takeover request holds", async () => {
    lifecycle.acquireComputerExecutionLease.mockRejectedValue(new ComputerBusyError());
    lifecycle.provisionComputer.mockRejectedValue(new Error("stop after the lease"));
    const prisma = {
      spaceMember: { count: vi.fn(async () => 1) },
      bot: { findFirst: vi.fn().mockResolvedValue(stoppedBot) },
      computerExecutionLease: {
        findUnique: vi.fn().mockResolvedValue({
          runId: "run-1",
          fence: 7,
          expiresAt: new Date(Date.now() + 60_000),
        }),
      },
      run: { findUnique: vi.fn().mockResolvedValue({ status: "waiting_takeover" }) },
    } as unknown as PrismaClient;

    await boot(prisma);

    expect(lifecycle.provisionComputer).toHaveBeenCalledWith(
      expect.anything(),
      "computer-1",
      expect.objectContaining({
        screenLeaseId: screenLeaseIdForRun({ runId: "run-1", fence: 7 }, "unused"),
      }),
    );
    expect(lifecycle.releaseComputerExecutionLease).not.toHaveBeenCalled();
  });

  it("signals the Space when an in-progress boot settles", async () => {
    const provision = deferred();
    lifecycle.provisionComputer.mockReturnValue(provision.promise);
    const publishSpaceChange = vi.fn();
    const prisma = {
      spaceMember: { count: vi.fn(async () => 1) },
      bot: { findFirst: vi.fn().mockResolvedValue(stoppedBot) },
    } as unknown as PrismaClient;

    const response = boot(prisma, publishSpaceChange);
    await vi.waitFor(() => expect(lifecycle.provisionComputer).toHaveBeenCalledOnce());
    expect(publishSpaceChange).not.toHaveBeenCalled();

    provision.reject(new ComputerRecoveryRequiredError());
    expect((await response)?.status).toBe(409);
    expect(publishSpaceChange).toHaveBeenCalledExactlyOnceWith(actor.spaceId, "computerUpdates");
  });

  it("reports a computer removed while the boot waited as not found", async () => {
    lifecycle.provisionComputer.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("No record was found for a query.", {
        code: "P2025",
        clientVersion: "test",
      }),
    );
    const prisma = {
      spaceMember: { count: vi.fn(async () => 1) },
      bot: {
        findFirst: vi.fn().mockResolvedValue({
          ...stoppedBot,
          computer: { ...stoppedBot.computer, state: "booting" },
        }),
      },
    } as unknown as PrismaClient;

    const response = await boot(prisma);

    expect(response?.status).toBe(404);
    expect(lifecycle.provisionComputer).toHaveBeenCalledOnce();
    expect(lifecycle.releaseComputerExecutionLease).toHaveBeenCalledOnce();
  });

  it("returns the quarantine recovery instruction over RPC without starting the computer", async () => {
    const error = new ComputerRecoveryRequiredError();
    lifecycle.provisionComputer.mockRejectedValue(error);
    const prisma = {
      spaceMember: { count: vi.fn(async () => 1) },
      bot: {
        findFirst: vi.fn().mockResolvedValue({
          ...stoppedBot,
          computer: { ...stoppedBot.computer, state: "quarantined" },
        }),
      },
    } as unknown as PrismaClient;

    const response = await boot(prisma);

    expect(response?.status).toBe(409);
    expect(await response?.text()).toContain(error.message);
    expect(lifecycle.provisionComputer).toHaveBeenCalledOnce();
    expect(lifecycle.releaseComputerExecutionLease).toHaveBeenCalledOnce();
  });

  it("tells the user to recover a computer that stays damaged after its automatic recovery", async () => {
    lifecycle.provisionComputer.mockRejectedValue(new SandboxDamagedError());
    const prisma = {
      spaceMember: { count: vi.fn(async () => 1) },
      bot: { findFirst: vi.fn().mockResolvedValue(stoppedBot) },
    } as unknown as PrismaClient;

    const response = await boot(prisma);

    expect(response?.status).toBe(409);
    expect(await response?.text()).toContain("Recover the computer to rebuild it.");
    expect(lifecycle.releaseComputerExecutionLease).toHaveBeenCalledOnce();
  });
});

describe("computer stop", () => {
  async function stopGuest(stop: ReturnType<typeof vi.fn>, paused = false, kind = "boat") {
    const computer = {
      id: "computer-1",
      spaceId: actor.spaceId,
      state: "running",
      providerRef: "boat-1",
      kind,
      homeKey: "home-1",
      scope: "dedicated",
      controlLeaseId: paused ? "lease" : null,
      controlBotId: paused ? "bot-1" : null,
    };
    const prisma = {
      $executeRaw: vi.fn(),
      spaceMember: { count: vi.fn(async () => 1) },
      bot: { findFirst: vi.fn().mockResolvedValue({ ...stoppedBot, computer }) },
      computer: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        update: vi.fn().mockResolvedValue(computer),
        findFirst: vi
          .fn()
          .mockResolvedValue({ state: "running", restorePending: false, screenGeneration: 0 }),
      },
      run: { findFirst: vi.fn().mockResolvedValue(null) },
      computerExecutionLease: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        deleteMany: vi.fn(),
        findUnique: vi.fn().mockResolvedValue(null),
      },
      computerRun: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    } as unknown as PrismaClient;
    const sandbox = {
      // biome-ignore lint/correctness/useYield: the damaged computer fails before its first file
      exportWorkspace: async function* () {
        if (paused) throw new SandboxPausedError("paused");
        throw new SandboxDamagedError();
      },
      stop,
    };
    const publishSpaceChange = vi.fn(async () => {});
    const deps = {
      ...routerDeps(prisma),
      events: { draftRecordingsOfLease: vi.fn(), publishSpaceChange },
      sandbox,
      home: {},
      jobs: { enqueue: vi.fn(), cancel: vi.fn() },
    } as unknown as RouterDeps;
    const { response } = await new RPCHandler(createRouter(deps)).handle(
      new Request("https://api.example.test/rpc/computer/stop", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: { botId: "bot-1" } }),
      }),
      { prefix: "/rpc", context: { actor } },
    );
    return { response, prisma, publishSpaceChange };
  }

  it("ends access but retains the paused guest's lease for teardown on resume", async () => {
    const { response, prisma, publishSpaceChange } = await stopGuest(vi.fn(), true);
    expect(response?.status).toBe(200);
    const data = vi.mocked(prisma.computer.updateMany).mock.calls.at(-1)?.[0].data;
    expect(data).toMatchObject({
      state: "stopped",
      controlHolder: "none",
      controlLeaseExpiresAt: new Date(0),
    });
    expect(data).not.toHaveProperty("controlLeaseId");
    expect(data).not.toHaveProperty("controlBotId");
    expect(publishSpaceChange).not.toHaveBeenCalled();
  });

  it("stops a damaged computer and records it stopped", async () => {
    const stop = vi.fn().mockResolvedValue(undefined);
    const { response, prisma, publishSpaceChange } = await stopGuest(stop, false, "local-vm");

    expect(response?.status).toBe(200);
    expect(stop).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      discardUnsaved: true,
    });
    expect(prisma.computer.updateMany).toHaveBeenCalledWith({
      where: { id: "computer-1", state: "suspending", providerRef: "boat-1", kind: "local-vm" },
      data: expect.objectContaining({ state: "stopped" }),
    });
    expect(prisma.computerRun.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ endReason: "stopped" }) }),
    );
    expect(prisma.computerExecutionLease.updateMany).toHaveBeenCalledWith({
      where: { computerId: "computer-1", botId: "bot-1" },
      data: { expiresAt: new Date(0) },
    });
    expect(prisma.computerExecutionLease.deleteMany).not.toHaveBeenCalled();
    expect(publishSpaceChange).toHaveBeenCalledWith(actor.spaceId, "computerUpdates");
  });

  it("marks a damaged computer whose stop fails as errored", async () => {
    const stop = vi.fn().mockRejectedValue(new Error("Boat refused the stop"));
    const { response, prisma, publishSpaceChange } = await stopGuest(stop);

    expect(response?.status).toBe(500);
    expect(stop).toHaveBeenCalledOnce();
    expect(prisma.computer.updateMany).toHaveBeenLastCalledWith({
      where: { id: "computer-1", state: "suspending" },
      data: { state: "error" },
    });
    expect(prisma.computer.update).not.toHaveBeenCalled();
    expect(publishSpaceChange).not.toHaveBeenCalled();
  });
});
