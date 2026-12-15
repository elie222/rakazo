import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { onError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import type { AdapterContext } from "@rakazo/adapter-kit";
import { FakeSandboxProvider, InMemoryJobQueue, LocalAgentHomeStore } from "@rakazo/adapters";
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
  seed: { state: string; providerRef: string | null; scope?: string },
  otherRun: unknown = null,
) {
  dataDir = await mkdtemp(path.join(tmpdir(), "computer-restart-"));
  const sandbox = new FakeSandboxProvider();
  const provisioned = await sandbox.provision({ botId: "bot", homePath: dataDir }, context);
  const row = {
    id: "computer",
    spaceId: "space",
    userId: "user",
    homeKey: "home",
    kind: provisioned.kind,
    providerRef: seed.providerRef,
    scope: seed.scope ?? "dedicated",
    state: seed.state,
    controlHolder: "none",
    controlLeaseId: null,
    maintenanceId: null,
    screenGeneration: 1,
    updatedAt: new Date(),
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
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Row }) => {
        // Model the atomic scalar predicates the lifecycle and route claims fence on.
        for (const key of ["state", "providerRef", "kind", "updatedAt", "maintenanceId"] as const) {
          if (!(key in where)) continue;
          if (key === "state" && typeof where.state === "object") {
            if ((where.state as { notIn: string[] }).notIn.includes(row.state)) return { count: 0 };
          } else if (where[key] !== row[key]) return { count: 0 };
        }
        Object.assign(row, { updatedAt: new Date(row.updatedAt.getTime() + 1) }, data);
        return { count: 1 };
      }),
    },
    computerExecutionLease: {
      updateMany: vi.fn(async () => ({ count: 0 })),
      findUnique: vi.fn(async () => null),
    },
    computerRun: {
      updateMany: vi.fn(async () => ({ count: 0 })),
      createMany: vi.fn(async () => ({ count: 1 })),
    },
    run: { findFirst: vi.fn(async () => otherRun) },
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
  } as unknown as PrismaClient;
  const deps = {
    prisma,
    sandbox,
    home: new LocalAgentHomeStore(dataDir),
    dataDir,
    jobs: new InMemoryJobQueue(),
    events: { publishSpaceChange: vi.fn() },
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

type Row = Awaited<ReturnType<typeof harness>>["row"];

async function restart(deps: RouterDeps) {
  const handler = new RPCHandler(createRouter(deps), {
    clientInterceptors: [onError((error, { path }) => handleRpcError(error, path))],
  });
  const { response } = await handler.handle(
    new Request("https://api.example.test/rpc/computer/restart", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ json: { botId: "bot" } }),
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
