import type { AdapterContext, ComputerRef } from "@rakazo/adapter-kit";
import { expect, it, vi } from "vitest";
import type { RunHold } from "../lifecycle/run-attempt.js";
import { BrowserEgressUnavailableError, runBrowserRouting } from "./run-browser-routing.js";

const setting = { deviceId: "device-example", hosts: ["www.example.com"] };
const computer: ComputerRef = {
  id: "computer-example",
  botId: "bot-example",
  kind: "docker",
  providerRef: "sandbox-example",
};

function resumedRun(browserEgress: typeof setting | null) {
  const selectRoute = vi.fn(async () => undefined);
  const updateMany = vi.fn(async () => ({ count: 1 }));
  const hold = {
    runId: "run-example",
    fence: 2,
    workerId: "worker-example",
    run: {
      userId: "user-example",
      spaceId: "space-example",
      browserEgressRoute: "desktop",
      browserEgressDeviceId: setting.deviceId,
    },
    deps: {
      prisma: { run: { updateMany } },
      sandbox: { async *execute() {} },
      jobs: { enqueue: async () => undefined },
      events: {},
      browserEgress: selectRoute,
    },
  } as unknown as RunHold;
  const records = { bot: { browserEgress, userId: "user-example" }, nonOwnerChatRun: false };
  const context: AdapterContext = {
    userId: "user-example",
    spaceId: "space-example",
    operationId: "operation-example",
    traceId: "trace-example",
    signal: new AbortController().signal,
  };
  const prepare = runBrowserRouting(
    hold,
    records as Parameters<typeof runBrowserRouting>[1],
    context,
    "dedicated",
  );
  return { prepare: () => prepare(computer, computer.id), selectRoute, updateMany };
}

it("resumes on the cloud when the owner turned off desktop routing", async () => {
  const run = resumedRun(null);
  await run.prepare();
  expect(run.selectRoute).not.toHaveBeenCalled();
  expect(run.updateMany).toHaveBeenCalledWith({
    where: { id: "run-example", status: "running", leaseOwner: "worker-example", leaseFence: 2 },
    data: { browserEgressRoute: "cloud", browserEgressDeviceId: null },
  });
});

it("reports an unavailable desktop without switching a still-approved route", async () => {
  const run = resumedRun(setting);
  await expect(run.prepare()).rejects.toBeInstanceOf(BrowserEgressUnavailableError);
  expect(run.updateMany).not.toHaveBeenCalled();
});
