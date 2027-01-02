import type { BackgroundJob, TelephonyProvider } from "@rakazo/adapter-kit";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { currentDbContext } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { PhoneCallService } from "./phone-call-service.js";

function callRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "call-1",
    spaceId: "space-1",
    userId: "user-1",
    botId: "bot-1",
    threadId: "thread-1",
    toLabel: "Corner Bistro",
    externalId: "ext-1",
    status: "connected",
    endReason: null,
    userHangupPending: false,
    outcome: null,
    connectedAt: new Date("2026-01-01T00:00:00Z"),
    maxSeconds: 300,
    ...overrides,
  };
}

function makeService(txOverrides: Record<string, unknown> = {}) {
  const wakeContexts: unknown[] = [];
  const tx = {
    $queryRaw: vi.fn(async () => []),
    phoneCall: {
      findUnique: vi.fn(async () => callRow()),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    lease: { findUnique: vi.fn(async () => null) },
    message: {
      findUnique: vi.fn(async () => ({ id: "msg-1" })),
      update: vi.fn(async () => ({})),
    },
    run: { create: vi.fn(async () => ({ id: "wake-run-1" })) },
    event: { create: vi.fn(async () => ({ seq: 1 })) },
    ...txOverrides,
  };
  const prisma = {
    $transaction: vi.fn(async (fn: (client: unknown) => Promise<unknown>) => fn(tx)),
  } as unknown as PrismaClient;
  const jobs = {
    enqueue: vi.fn(async (job: BackgroundJob) => {
      if (job.name === "run.continue") wakeContexts.push(currentDbContext());
    }),
    enqueueIn: vi.fn(async () => undefined),
    enqueueManyIn: vi.fn(async () => undefined),
    cancelIn: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  };
  const service = new PhoneCallService({
    prisma,
    events: { notify: vi.fn(async () => undefined) } as unknown as ThreadEvents,
    jobs,
    telephony: {} as TelephonyProvider,
    providerId: "emulator",
    publicOrigin: "http://127.0.0.1:3110",
    limits: { maxNumbers: 100, dailyCalls: 10, maxCallMinutes: 5 },
    checkVoice: vi.fn(async () => undefined),
  });
  return { service, jobs, wakeContexts };
}

describe("PhoneCallService wake context", () => {
  it("wakes the follow-up run inside the call's tenant context on finish", async () => {
    const { service, wakeContexts } = makeService();

    await service.finish("call-1", { reason: "failed" });

    expect(wakeContexts).toEqual([{ kind: "tenant", spaceId: "space-1", userId: "user-1" }]);
  });

  it("wakes the follow-up run inside the call's tenant context on wakeAfterMedia", async () => {
    const { service, wakeContexts } = makeService({
      phoneCall: {
        findUnique: vi.fn(async () => callRow({ endReason: "completed" })),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
    });

    await service.wakeAfterMedia("call-1", "thread-1");

    expect(wakeContexts).toEqual([{ kind: "tenant", spaceId: "space-1", userId: "user-1" }]);
  });
});
