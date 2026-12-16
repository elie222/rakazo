import { loadRunTurnCheckpoint } from "@rakazo/db";
import { PLAN_LIMIT_PROVIDERS, planLimitsReader } from "../../billing/plan-limits.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import { resolveConnectedRunModel } from "../turn/run-model.js";
import type { TurnCheckpoint } from "../turn/turn-checkpoint.js";
import { wakeRun } from "../wakeups/wake-run.js";

const quotaCheckDefaults = {
  loadCheckpoint: loadRunTurnCheckpoint,
  resolveModel: resolveConnectedRunModel,
  readSnapshot: planLimitsReader.readSnapshot.bind(planLimitsReader),
  wake: wakeRun,
};

export type QuotaCheckDependencies = typeof quotaCheckDefaults;

const CHECK_MS = 15 * 60_000;
const FALLBACK_MS = 60 * 60_000;

function quotaModel(saved: TurnCheckpoint) {
  const mode = saved.computerMode;
  return mode ? mode[mode.mode] : saved.backupModel;
}

function readableQuota(saved: TurnCheckpoint) {
  const model = quotaModel(saved);
  return Boolean(
    model?.auth === "oauth" && model.connectionId && PLAN_LIMIT_PROVIDERS.includes(model.provider),
  );
}

export function initialQuotaWakeAt(saved: TurnCheckpoint): number {
  const schedule = saved.quotaSchedule!;
  return Math.min(
    schedule.retryAt,
    schedule.startedAt + (readableQuota(saved) ? CHECK_MS : FALLBACK_MS),
  );
}

/** A missing or stale reading never proves that the allowance replenished. */
export function nextQuotaWakeAt(
  schedule: NonNullable<TurnCheckpoint["quotaSchedule"]>,
  now: number,
  allowance: "available" | "exhausted" | "unknown",
): number | undefined {
  if (now >= schedule.retryAt || allowance === "available") return undefined;
  if (allowance === "exhausted") return Math.min(schedule.retryAt, now + CHECK_MS);
  const fallbackAt = schedule.startedAt + FALLBACK_MS;
  return now >= fallbackAt ? undefined : Math.min(schedule.retryAt, fallbackAt, now + CHECK_MS);
}

/** Check before claiming an attempt, so waiting does not start a turn or clear its activity. */
export async function deferQuotaCheck(
  deps: ExecutorDeps,
  run: {
    id: string;
    spaceId: string;
    userId: string;
    status: string;
    wakeAt: Date | null;
    leaseFence: number;
    startedAt: Date | null;
  },
): Promise<boolean> {
  if (run.status !== "queued" || !run.wakeAt || !run.startedAt) return false;
  const quota = { ...quotaCheckDefaults, ...deps.quotaCheck };
  let saved: TurnCheckpoint;
  try {
    const blob = await quota.loadCheckpoint(deps.prisma, run);
    if (!blob) return false;
    saved = JSON.parse(blob) as TurnCheckpoint;
  } catch {
    // Normal turn setup owns checkpoint recovery and error reporting.
    return false;
  }
  const schedule = saved.quotaSchedule;
  if (
    saved.quotaWait !== true ||
    !schedule ||
    !Number.isFinite(schedule.retryAt) ||
    !Number.isFinite(schedule.startedAt) ||
    Date.now() >= schedule.retryAt
  )
    return false;
  if (run.wakeAt.getTime() > Date.now()) return true;

  let allowance: "available" | "exhausted" | "unknown" = "unknown";
  const selected = quotaModel(saved);
  if (selected?.connectionId && readableQuota(saved)) {
    try {
      const model = await quota.resolveModel(
        deps,
        run,
        selected.provider,
        selected.id,
        undefined,
        true,
        selected.thinkingLevel,
        selected.connectionId,
      );
      const credential = await deps.prisma.userModelCredential.findFirst({
        where: { id: selected.connectionId, userId: run.userId },
        select: { secretId: true },
      });
      if (credential && model.connectionId === selected.connectionId && model.oauth) {
        const reading = await quota.readSnapshot(
          `${run.userId}:${credential.secretId}`,
          selected.provider,
          { ...model.oauth.credential },
          { refresh: true },
        );
        if (reading?.status === "ok" && reading.windows.length) {
          allowance = reading.windows.some((window) => window.usedPercent >= 100)
            ? "exhausted"
            : "available";
        }
      }
    } catch {
      // Do not log provider account details. A bounded inference retry handles unavailable reads.
    }
  }
  const next = nextQuotaWakeAt(schedule, Date.now(), allowance);
  if (next === undefined) return false;
  const wakeAt = new Date(next);
  // Another worker may have claimed or cancelled the run while the provider was queried.
  const updated = await deps.prisma.run.updateMany({
    where: { id: run.id, status: "queued", leaseFence: run.leaseFence, wakeAt: run.wakeAt },
    data: { wakeAt },
  });
  if (updated.count === 1) await quota.wake(deps.jobs, run.id, { at: wakeAt });
  return true;
}
