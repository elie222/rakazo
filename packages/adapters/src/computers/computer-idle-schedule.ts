import type { BackgroundJob, JobPublisher } from "@rakazo/adapter-kit";
import { computerSleepJob } from "@rakazo/adapter-kit";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { BOOT_CLAIM_STALE_MS } from "./computer-execution-lease.js";
import { sandboxIdleMs } from "./computer-idle-policy.js";
import { recoverAbandonedBoot } from "./computer-recovery.js";
import { sandboxKindsWhere } from "./sandbox/sandbox-kind-capabilities.js";

/**
 * A suspend claim this old belongs to a sleep job that died mid-checkpoint, usually with its
 * worker in a deploy. The computer is still up on its provider, so the next idle check takes the
 * claim over instead of leaving it running until its next use.
 */
export const ABANDONED_SUSPEND_CLAIM_MS = 60 * 60 * 1000;
const IDLE_SWEEP_INTERVAL_MS = 10 * 60 * 1000;
const MAX_HOLD_RENEWAL_MS = 10 * 60 * 1000;

export function computerIdleSleepEnabled(): boolean {
  return process.env.SANDBOX_IDLE_MS?.trim() !== "0";
}

export function scheduleComputerSleep(
  jobs: JobPublisher,
  computerId: string,
  notAfter?: Date,
  notBefore?: Date,
): void {
  if (!computerId || !computerIdleSleepEnabled()) return;
  const idleAt = Date.now() + sandboxIdleMs();
  const at = Math.max(
    notAfter ? Math.min(idleAt, notAfter.getTime()) : idleAt,
    notBefore?.getTime() ?? 0,
  );
  jobs.enqueue(computerSleepJob(computerId, new Date(at))).catch((error) => {
    // The idle sweeper queues a fresh check for every running computer.
    getLogger().warn("computer.sleep_schedule_failed", { "computer.id": computerId, error });
  });
}

// File reads and other activity can postpone the idle job indefinitely. A timed hold
// must renew on its own key regardless of the automatic sleep interval.
function holdRenewalJob(computerId: string, until: Date): BackgroundJob | undefined {
  // Some providers use the idle window itself as their timeout. Leave half for queue delay.
  const next = Date.now() + Math.min(MAX_HOLD_RENEWAL_MS, Math.floor(sandboxIdleMs() / 2));
  if (next >= until.getTime()) return;
  return {
    name: "computer.sleep",
    payload: { computerId, renewHold: true },
    replaceKey: `computer.renew-hold:${computerId}`,
    availableAt: new Date(next),
  };
}

export function scheduleHoldRenewal(jobs: JobPublisher, computerId: string, until: Date) {
  const job = holdRenewalJob(computerId, until);
  if (job)
    jobs.enqueue(job).catch((error) => {
      getLogger().warn("computer.hold_schedule_failed", { "computer.id": computerId, error });
    });
}

/**
 * An idle check at `at` that renews the computer's credit hold, or stops it when nothing more is
 * funded. Its own key keeps activity that postpones the idle check from postponing this one.
 */
export function scheduleComputerBillingCheck(jobs: JobPublisher, computerId: string, at: Date) {
  jobs
    .enqueue({
      name: "computer.sleep",
      payload: { computerId },
      replaceKey: `computer.billing-hold:${computerId}`,
      availableAt: at,
    })
    .catch((error) => {
      // The idle sweeper's checks schedule it again.
      getLogger().warn("computer.billing_schedule_failed", { "computer.id": computerId, error });
    });
}

/**
 * Gives every computer that may still be up on its provider a pending idle check. Each sleep job
 * schedules the next one, but a job that exhausted its retries, or died with its worker, leaves
 * its computer running and billing until the next use. Runs about every ten minutes on the
 * reconciler's tick and leaves a check that is already pending alone.
 */
export function createIdleComputerSweeper(
  deps: { prisma: PrismaClient; jobs: JobPublisher; events?: ThreadEvents },
  options: { intervalMs?: number } = {},
): () => Promise<void> {
  const intervalMs = options.intervalMs ?? IDLE_SWEEP_INTERVAL_MS;
  let lastRun: number | undefined;
  return async () => {
    const now = Date.now();
    const automatic = computerIdleSleepEnabled();
    if (lastRun !== undefined && now - lastRun < intervalMs) return;
    lastRun = now;
    const nowDate = new Date(now);
    const abandonedBefore = new Date(now - ABANDONED_SUSPEND_CLAIM_MS);
    const bootAbandonedBefore = new Date(now - BOOT_CLAIM_STALE_MS);
    const [computers, staleBooting] = await Promise.all([
      deps.prisma.computer.findMany({
        where: {
          providerRef: { not: null },
          kind: { notIn: sandboxKindsWhere((capabilities) => capabilities.runsOnUserMachine) },
          ...(automatic
            ? {
                OR: [
                  { state: "running" },
                  { state: "suspending", updatedAt: { lte: abandonedBefore } },
                ],
              }
            : { state: "running", awakeUntil: { gt: nowDate } }),
        },
        select: { id: true, awakeUntil: true },
      }),
      deps.prisma.computer.findMany({
        where: {
          state: "booting",
          maintenanceId: null,
          updatedAt: { lte: bootAbandonedBefore },
        },
        select: {
          id: true,
          spaceId: true,
          userId: true,
          scope: true,
          memberBotId: true,
          kind: true,
          providerRef: true,
          state: true,
          maintenanceId: true,
          updatedAt: true,
          homeRevision: true,
          homeRevisionAt: true,
          homeBackupPendingAt: true,
          homeSaveLimit: true,
          homeStorageRevision: true,
          homeDiskId: true,
          restorePending: true,
        },
      }),
    ]);
    const recovery = { keepExisting: true, replaceLockedBefore: abandonedBefore };
    await Promise.all([
      ...computers.flatMap(({ id, awakeUntil }) => {
        const pending = [];
        if (automatic) pending.push(computerSleepJob(id, new Date(now + sandboxIdleMs())));
        const renewal = awakeUntil && holdRenewalJob(id, awakeUntil);
        if (renewal) pending.push(renewal);
        return pending.map((job) => deps.jobs.enqueue({ ...job, ...recovery }));
      }),
      ...staleBooting.map((computer) => recoverAbandonedBoot(deps, computer, nowDate)),
    ]);
  };
}
