import type { AdapterContext, BrowserEgressRoute, ComputerRef } from "@rakazo/adapter-kit";
import { SandboxDamagedError } from "@rakazo/adapter-kit";
import { expect, it, vi } from "vitest";
import type { RunHold } from "../lifecycle/run-attempt.js";
import { runBrowserRouting } from "./run-browser-routing.js";

const setting = {
  deviceId: "device-example",
  hosts: ["www.example.com"],
  revision: "24686078-c41e-4994-bdaa-5dd3721869bd",
  consent: { expectedRevision: null, nonce: "4e951aa7-1a45-4389-acf7-979ff67be227" },
};
const computer: ComputerRef = {
  id: "computer-example",
  botId: "bot-example",
  kind: "docker",
  providerRef: "sandbox-example",
};

function runWithRouting(options: {
  browserEgress: typeof setting | null;
  currentSetting?: typeof setting | null;
  routeState?: "desktop" | "installing" | "default" | null;
  route?: BrowserEgressRoute;
  issuerDisabled?: boolean;
  revoked?: boolean;
  revokeDuringSetup?: boolean;
}) {
  const { browserEgress, currentSetting = browserEgress, routeState = "desktop", route } = options;
  const selectRoute = vi.fn(async () => route);
  const updateMany = vi.fn(async () => ({ count: 1 }));
  let revoked = Boolean(options.revoked);
  const configureBrowserEgress = vi.fn(async () => {
    if (options.revokeDuringSetup) revoked = true;
    return true;
  });
  const releaseScreen = vi.fn(async () => undefined);
  const prisma = {
    bot: { findFirst: async () => ({ browserEgress: currentSetting }) },
    userDevice: { findFirst: async () => (revoked ? null : { id: setting.deviceId }) },
    run: { updateMany },
    $queryRaw: async (query: TemplateStringsArray) =>
      query.join("").includes("FROM user_devices") && !revoked ? [{ id: setting.deviceId }] : [],
    $transaction: (run: (tx: unknown) => Promise<unknown>) => run(prisma),
  };
  const hold = {
    runId: "run-example",
    fence: 2,
    workerId: "worker-example",
    run: {
      botId: computer.botId,
      userId: "user-example",
      spaceId: "space-example",
      trigger: "user",
      browserEgressRoute: routeState,
      browserEgressDeviceId: setting.deviceId,
    },
    deps: {
      prisma,
      sandbox: { async *execute() {}, configureBrowserEgress, releaseScreen },
      events: {},
      browserEgress: options.issuerDisabled ? undefined : selectRoute,
    },
  } as unknown as RunHold;
  const records = { bot: { browserEgress, userId: "user-example" }, nonOwnerChatRun: false };
  const controller = new AbortController();
  const context: AdapterContext = {
    userId: "user-example",
    spaceId: "space-example",
    operationId: "operation-example",
    traceId: "trace-example",
    screenLeaseId: "run-example:2",
    signal: controller.signal,
  };
  const prepare = runBrowserRouting(
    hold,
    records as Parameters<typeof runBrowserRouting>[1],
    context,
    "dedicated",
  );
  return {
    prepare: () => prepare(computer),
    selectRoute,
    updateMany,
    configureBrowserEgress,
    abort: () => controller.abort(),
    releaseScreen,
  };
}

it.each([
  ["desktop", null],
  ["desktop", { ...setting, deviceId: "replacement-device" }],
  ["installing", null],
] as const)(
  "retires a %s route and keeps the viewer when the original pairing is no longer approved",
  async (routeState, browserEgress) => {
    const run = runWithRouting({ browserEgress, routeState });
    await run.prepare();
    expect(run.selectRoute).not.toHaveBeenCalled();
    expect(run.releaseScreen).toHaveBeenCalledExactlyOnceWith(
      computer,
      expect.objectContaining({
        screenLeaseId: "run-example:2",
        keepScreenWarm: true,
        browserEgressActive: true,
      }),
    );
    expect(run.releaseScreen.mock.invocationCallOrder[0]).toBeLessThan(
      run.updateMany.mock.invocationCallOrder[0]!,
    );
    expect(run.updateMany).toHaveBeenCalledWith({
      where: { id: "run-example", status: "running", leaseOwner: "worker-example", leaseFence: 2 },
      data: { browserEgressRoute: "cloud", browserEgressDeviceId: null },
    });
  },
);

it("reports an unavailable desktop without switching a still-approved route", async () => {
  const run = runWithRouting({ browserEgress: setting });
  await expect(run.prepare()).rejects.toThrow("The paired computer is unavailable");
  expect(run.updateMany).not.toHaveBeenCalled();
});

it("resumes in the cloud when paired browser routing is disabled on the server", async () => {
  const run = runWithRouting({ browserEgress: setting, issuerDisabled: true });
  await run.prepare();
  expect(run.releaseScreen).toHaveBeenCalledOnce();
  expect(run.updateMany).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ data: { browserEgressRoute: "cloud", browserEgressDeviceId: null } }),
  );
});

it("keeps the default browser route when the owner approves sites after the run starts", async () => {
  const first = runWithRouting({ browserEgress: null, routeState: null });
  await first.prepare();
  expect(first.updateMany).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ data: { browserEgressRoute: "default" } }),
  );

  const resumed = runWithRouting({
    browserEgress: setting,
    routeState: "default",
    route: { relay: "wss://app.example.test/egress", ticket: "test-ticket", hosts: setting.hosts },
  });
  await resumed.prepare();
  expect(resumed.selectRoute).not.toHaveBeenCalled();
  expect(resumed.configureBrowserEgress).not.toHaveBeenCalled();
});

it("resumes in the cloud when the computer no longer supports the approved desktop route", async () => {
  const run = runWithRouting({
    browserEgress: setting,
    route: { relay: "wss://app.example.test/egress", ticket: "test-ticket", hosts: setting.hosts },
  });
  run.configureBrowserEgress.mockResolvedValueOnce(false);
  await run.prepare();
  expect(run.releaseScreen).toHaveBeenCalledOnce();
  expect(run.updateMany).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ data: { browserEgressRoute: "cloud", browserEgressDeviceId: null } }),
  );
});

it("retires a paused run's proxy and resumes in the cloud after unpairing", async () => {
  const run = runWithRouting({
    browserEgress: setting,
    revoked: true,
    route: {
      relay: "wss://app.example.test/egress",
      ticket: "test-ticket",
      hosts: setting.hosts,
    },
  });
  await run.prepare();
  expect(run.configureBrowserEgress).not.toHaveBeenCalled();
  expect(run.releaseScreen).toHaveBeenCalledOnce();
  expect(run.updateMany).toHaveBeenCalledWith({
    where: { id: "run-example", status: "running", leaseOwner: "worker-example", leaseFence: 2 },
    data: { browserEgressRoute: "cloud", browserEgressDeviceId: null },
  });
});

it.each([null, { ...setting, revision: "dce9a7d9-001e-4fc9-bce5-b751e367917c" }])(
  "uses the cloud if the original desktop approval changes during startup",
  async (currentSetting) => {
    const run = runWithRouting({
      browserEgress: setting,
      currentSetting,
      routeState: null,
      route: {
        relay: "wss://app.example.test/egress",
        ticket: "test-ticket",
        hosts: setting.hosts,
      },
    });
    await run.prepare();
    expect(run.selectRoute).toHaveBeenCalledOnce();
    expect(run.configureBrowserEgress).not.toHaveBeenCalled();
    expect(run.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { browserEgressRoute: "cloud", browserEgressDeviceId: null },
      }),
    );
  },
);

it("removes the installed route when approval changes before the run records it", async () => {
  const run = runWithRouting({
    browserEgress: setting,
    routeState: null,
    route: { relay: "wss://app.example.test/egress", ticket: "test-ticket", hosts: setting.hosts },
  });
  run.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
  await run.prepare();
  expect(run.updateMany).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({ data: { browserEgressRoute: "installing" } }),
  );
  expect(run.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
    run.configureBrowserEgress.mock.invocationCallOrder[0]!,
  );
  expect(run.updateMany).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({
      where: expect.objectContaining({
        bot: expect.objectContaining({
          browserEgress: { path: ["revision"], equals: setting.revision },
          space: { memberships: { none: { userId: { not: "user-example" } } } },
        }),
      }),
      data: { browserEgressRoute: "desktop", browserEgressDeviceId: setting.deviceId },
    }),
  );
  expect(run.releaseScreen).toHaveBeenCalledOnce();
  expect(run.updateMany).toHaveBeenNthCalledWith(
    3,
    expect.objectContaining({ data: { browserEgressRoute: "cloud", browserEgressDeviceId: null } }),
  );
});

it("falls back to cloud if the pairing is revoked during browser setup", async () => {
  const run = runWithRouting({
    browserEgress: setting,
    routeState: null,
    revokeDuringSetup: true,
    route: { relay: "wss://app.example.test/egress", ticket: "test-ticket", hosts: setting.hosts },
  });
  await run.prepare();
  expect(run.configureBrowserEgress).toHaveBeenCalledOnce();
  expect(run.releaseScreen).toHaveBeenCalledOnce();
  expect(run.updateMany).toHaveBeenCalledTimes(2);
  expect(run.updateMany).toHaveBeenLastCalledWith(
    expect.objectContaining({ data: { browserEgressRoute: "cloud", browserEgressDeviceId: null } }),
  );
});

it("refreshes the ticket when the paired computer's approved sites change during resume", async () => {
  const currentSetting = {
    ...setting,
    revision: "dce9a7d9-001e-4fc9-bce5-b751e367917c",
    hosts: ["other.example.com"],
  };
  const route = {
    relay: "wss://app.example.test/egress",
    ticket: "old-ticket",
    hosts: setting.hosts,
  };
  const refreshed = { ...route, ticket: "refreshed-ticket", hosts: currentSetting.hosts };
  const run = runWithRouting({ browserEgress: setting, currentSetting, route });
  run.selectRoute.mockResolvedValueOnce(refreshed);
  await run.prepare();
  expect(run.selectRoute).toHaveBeenCalledTimes(2);
  expect(run.configureBrowserEgress).toHaveBeenCalledWith(computer, refreshed, expect.anything());
  expect(run.releaseScreen).not.toHaveBeenCalled();
});

it("retires a route after losing the setup response without recording cloud fallback", async () => {
  const run = runWithRouting({
    browserEgress: setting,
    routeState: null,
    route: { relay: "wss://app.example.test/egress", ticket: "test-ticket", hosts: setting.hosts },
  });
  run.configureBrowserEgress.mockRejectedValueOnce(new Error("Lost the command result"));
  await expect(run.prepare()).rejects.toMatchObject({
    message: expect.stringContaining("The bot’s computer could not set up browser routing"),
    cause: expect.any(Error),
  });
  expect(run.releaseScreen).toHaveBeenCalledExactlyOnceWith(
    computer,
    expect.objectContaining({ screenLeaseId: "run-example:2", browserEgressActive: true }),
  );
  expect(run.updateMany).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ data: { browserEgressRoute: "installing" } }),
  );
});

it("retires a partially installed route when the run is aborted during setup", async () => {
  const run = runWithRouting({
    browserEgress: setting,
    routeState: null,
    route: { relay: "wss://app.example.test/egress", ticket: "test-ticket", hosts: setting.hosts },
  });
  run.configureBrowserEgress.mockImplementationOnce(async () => {
    run.abort();
    throw new Error("Lost the command result");
  });
  await expect(run.prepare()).rejects.toMatchObject({ name: "AbortError" });
  expect(run.releaseScreen).toHaveBeenCalledExactlyOnceWith(
    computer,
    expect.objectContaining({
      screenLeaseId: "run-example:2",
      signal: expect.objectContaining({ aborted: false }),
    }),
  );
  expect(run.updateMany).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ data: { browserEgressRoute: "installing" } }),
  );
});

it("preserves the recovery error if the provider detects a damaged computer", async () => {
  const run = runWithRouting({
    browserEgress: setting,
    routeState: null,
    route: { relay: "wss://app.example.test/egress", ticket: "test-ticket", hosts: setting.hosts },
  });
  const damage = new SandboxDamagedError();
  run.configureBrowserEgress.mockRejectedValueOnce(damage);
  await expect(run.prepare()).rejects.toBe(damage);
  expect(run.updateMany).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ data: { browserEgressRoute: "installing" } }),
  );
});
