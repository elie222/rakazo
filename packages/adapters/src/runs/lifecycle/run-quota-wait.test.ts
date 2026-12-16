import { afterEach, describe, expect, it, vi } from "vitest";
import { executorDeps, fakePrisma } from "../executor/executor.test-support.js";
import type { QuotaCheckDependencies } from "./run-quota-wait.js";
import { deferQuotaCheck, nextQuotaWakeAt } from "./run-quota-wait.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const minute = 60_000;
const startedAt = 1_800_000_000_000;
const schedule = { startedAt, retryAt: startedAt + 3 * 24 * 60 * minute };

describe("quota suspension scheduling", () => {
  it("resumes immediately when a long quota window replenishes early", () => {
    expect(nextQuotaWakeAt(schedule, startedAt + 15 * minute, "available")).toBeUndefined();
  });

  it("continues checking exhausted allowances without moving the deadline", () => {
    expect(nextQuotaWakeAt(schedule, startedAt + 15 * minute, "exhausted")).toBe(
      startedAt + 30 * minute,
    );
    expect(nextQuotaWakeAt(schedule, schedule.retryAt - minute, "exhausted")).toBe(
      schedule.retryAt,
    );
  });

  it("allows inference after an hour without a reliable reading", () => {
    expect(nextQuotaWakeAt(schedule, startedAt + 15 * minute, "unknown")).toBe(
      startedAt + 30 * minute,
    );
    expect(nextQuotaWakeAt(schedule, startedAt + 30 * minute, "unknown")).toBe(
      startedAt + 45 * minute,
    );
    expect(nextQuotaWakeAt(schedule, startedAt + 45 * minute, "unknown")).toBe(
      startedAt + 60 * minute,
    );
    expect(nextQuotaWakeAt(schedule, startedAt + 60 * minute, "unknown")).toBeUndefined();
  });

  it("honors the scheduled deadline even when the reader still reports exhaustion", () => {
    expect(nextQuotaWakeAt(schedule, schedule.retryAt, "exhausted")).toBeUndefined();
  });
});

describe("early quota replenishment", () => {
  it("allows continuation days before the reported reset", () => {
    const now = startedAt + 30 * minute;
    expect(schedule.retryAt - now).toBeGreaterThan(2 * 24 * 60 * minute);
    expect(nextQuotaWakeAt(schedule, now, "available")).toBeUndefined();
  });

  it("continues periodic checks throughout a multi-day suspension", () => {
    for (let now = startedAt + 15 * minute; now < schedule.retryAt; now += 15 * minute) {
      expect(nextQuotaWakeAt(schedule, now, "exhausted")).toBe(
        Math.min(schedule.retryAt, now + 15 * minute),
      );
    }
  });

  it("does not postpone inference beyond the original deadline", () => {
    const shortSchedule = {
      startedAt,
      retryAt: startedAt + 20 * minute,
    };
    expect(nextQuotaWakeAt(shortSchedule, startedAt + 15 * minute, "unknown")).toBe(
      shortSchedule.retryAt,
    );
  });
});

describe("durable quota checks", () => {
  function fixture() {
    const now = startedAt + 15 * minute;
    vi.spyOn(Date, "now").mockReturnValue(now);

    const run = {
      id: "run-1",
      spaceId: "space-1",
      userId: "user-1",
      status: "queued",
      wakeAt: new Date(now),
      startedAt: new Date(startedAt),
      leaseFence: 1,
    };

    const updateMany = vi.fn().mockResolvedValue({ count: 1 });

    const loadCheckpoint = vi.fn<QuotaCheckDependencies["loadCheckpoint"]>();
    const resolveModel = vi.fn<QuotaCheckDependencies["resolveModel"]>();
    const read = vi.fn<QuotaCheckDependencies["readSnapshot"]>();
    const wake = vi.fn<QuotaCheckDependencies["wake"]>();

    const deps = executorDeps({
      prisma: fakePrisma({
        run: { updateMany },
        userModelCredential: {
          findFirst: vi.fn().mockResolvedValue({ secretId: "secret-1" }),
        },
      }),
      quotaCheck: { loadCheckpoint, resolveModel, readSnapshot: read, wake },
    });

    loadCheckpoint.mockResolvedValue(
      JSON.stringify({
        quotaWait: true,
        quotaSchedule: schedule,
        backupModel: {
          provider: "openai-codex",
          id: "fixture-model",
          connectionId: "connection-1",
          auth: "oauth",
        },
      }),
    );

    resolveModel.mockResolvedValue({
      provider: "openai-codex",
      id: "fixture-model",
      connectionId: "connection-1",
      oauth: {
        credential: {
          type: "oauth",
          access: "fixture-access",
          refresh: "fixture-refresh",
          expires: now + 60 * minute,
        },
      },
    });

    return { now, run, deps, updateMany, read, resolveModel, wake };
  }

  it("allows the original run to resume when both windows replenish early", async () => {
    const { run, deps, updateMany, read, now, resolveModel, wake } = fixture();

    read.mockResolvedValue({
      status: "ok",
      fetchedAt: new Date(now).toISOString(),
      windows: [
        { period: "session", usedPercent: 0, resetsAt: null },
        { period: "week", usedPercent: 0, resetsAt: null },
      ],
    });

    expect(await deferQuotaCheck(deps, run)).toBe(false);
    expect(updateMany).not.toHaveBeenCalled();
    expect(wake).not.toHaveBeenCalled();
    expect(resolveModel).toHaveBeenCalledWith(
      deps,
      run,
      "openai-codex",
      "fixture-model",
      undefined,
      true,
      undefined,
      "connection-1",
    );
    expect(read).toHaveBeenCalledWith(
      "user-1:secret-1",
      "openai-codex",
      expect.objectContaining({ access: "fixture-access" }),
      { refresh: true },
    );
  });

  it("keeps waiting when the weekly window remains exhausted", async () => {
    const { run, deps, updateMany, read, now, wake } = fixture();

    read.mockResolvedValue({
      status: "ok",
      fetchedAt: new Date(now).toISOString(),
      windows: [
        { period: "session", usedPercent: 0, resetsAt: null },
        { period: "week", usedPercent: 100, resetsAt: null },
      ],
    });

    const next = new Date(now + 15 * minute);

    expect(await deferQuotaCheck(deps, run)).toBe(true);
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: run.id,
        status: "queued",
        leaseFence: run.leaseFence,
        wakeAt: run.wakeAt,
      },
      data: { wakeAt: next },
    });
    expect(wake).toHaveBeenCalledWith(deps.jobs, run.id, { at: next });
  });

  it("does not mistake stale available allowance for replenishment", async () => {
    const { run, deps, updateMany, read, now } = fixture();

    read.mockResolvedValue({
      status: "stale",
      fetchedAt: new Date(now - 5 * minute).toISOString(),
      windows: [
        { period: "session", usedPercent: 0, resetsAt: null },
        { period: "week", usedPercent: 0, resetsAt: null },
      ],
    });

    expect(await deferQuotaCheck(deps, run)).toBe(true);
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { wakeAt: new Date(now + 15 * minute) },
      }),
    );
  });

  it("does not enqueue another wakeup if cancellation or another worker wins", async () => {
    const { run, deps, updateMany, read, now, wake } = fixture();

    read.mockResolvedValue({
      status: "ok",
      fetchedAt: new Date(now).toISOString(),
      windows: [{ period: "week", usedPercent: 100, resetsAt: null }],
    });
    updateMany.mockResolvedValue({ count: 0 });

    expect(await deferQuotaCheck(deps, run)).toBe(true);
    expect(wake).not.toHaveBeenCalled();
  });
});
