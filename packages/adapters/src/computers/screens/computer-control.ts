import type { AdapterContext, JobPublisher, SandboxProvider } from "@rakazo/adapter-kit";
import { computerControlExpireJob, computerControlExpireJobKey } from "@rakazo/adapter-kit";
import { COMPUTER_CONTROL_LEASE_MS, RELEASED_CONTROL, stoppedComputer } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { lockRows, recordComputerRunEnd } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { wakeRun } from "../../runs/wakeups/wake-run.js";
import { isAbandonedLifecycleClaim } from "../computer-execution-lease.js";
import { loadComputer } from "../computer-idle-policy.js";
import { lostComputerDiskUpdate } from "../computer-recovery.js";
import { isSandboxDamagedError, isSandboxGoneError } from "../sandbox/sandbox-errors.js";
import { toComputerRef } from "./computer-support.js";

// Who holds a computer's user control is decided in one place, next to the computer rows.
export {
  anotherPersonHoldsControl,
  hasActiveComputerControl,
  holdsUserControl,
  userControlHeldBy,
} from "@rakazo/db";

export const CONTROL_LEASE_MS = COMPUTER_CONTROL_LEASE_MS;
const CONTROL_BOOT_DEFER_MS = 15_000;

export function controlLeaseExpiresAt(now = new Date()): Date {
  return new Date(now.getTime() + CONTROL_LEASE_MS);
}

export function scheduleComputerControlExpiry(
  jobs: JobPublisher,
  computerId: string,
  leaseId: string,
  expiresAt: Date,
): Promise<void> {
  return jobs.enqueue(computerControlExpireJob(computerId, leaseId, expiresAt));
}

export async function enqueueTakeoverContinuation(
  jobs: JobPublisher,
  runId: string | null,
): Promise<void> {
  if (runId) await wakeRun(jobs, runId);
}

/**
 * Clears controlHolder=user left without a lease id. A lease with an id ends only through
 * expireComputerControl, which stops the person's input first.
 */
export async function clearInactiveUserComputerControl(
  prisma: PrismaClient,
  computerId: string,
): Promise<boolean> {
  const cleared = await prisma.computer.updateMany({
    where: { id: computerId, controlHolder: "user", controlLeaseId: null },
    data: RELEASED_CONTROL,
  });
  return cleared.count === 1;
}

/** Revoke provider screen control. Gone sandbox ⇒ already released; damaged sandbox ⇒ stop it
 * so interactive input ends and the next start recovers. Drop the stranded ref unless
 * clearGoneRef: false (mid-replacement still names that ref for activation CAS). */
export async function revokeScreenControl(
  deps: { prisma: PrismaClient; sandbox: SandboxProvider | undefined },
  computer: {
    id: string;
    homeKey: string;
    kind: string;
    providerRef: string | null;
    runningSince?: Date | null;
  },
  context: AdapterContext,
  leaseId: string | undefined,
  opts?: { clearGoneRef?: boolean },
): Promise<void> {
  if (!computer.providerRef) return;
  const ref = toComputerRef(computer);
  try {
    await deps.sandbox?.setScreenControl?.(ref, false, context, leaseId);
  } catch (error) {
    if (isSandboxDamagedError(error)) {
      await stopDamagedSandboxForRevoke(deps, computer, ref, context, leaseId, error, opts);
      return;
    }
    if (!isSandboxGoneError(error)) throw error;
    if (opts?.clearGoneRef === false) return;
    getLogger().warn(`computer ${computer.id} sandbox ${computer.providerRef} is gone`, { error });
    const stopped = await deps.prisma.$transaction(async (tx) => {
      const data = await lostComputerDiskUpdate(tx, computer, { control: "keep" });
      const current = await loadComputer(tx, computer.id);
      if (
        !current ||
        current.providerRef !== computer.providerRef ||
        current.kind !== computer.kind
      )
        return;
      // Fence by lease + skip booting/suspending so a stale gone-cleanup cannot clobber an
      // in-flight replace/boot that still names this providerRef.
      const cleared = await tx.computer.updateMany({
        where: {
          id: computer.id,
          providerRef: computer.providerRef,
          state: { notIn: ["booting", "suspending"] },
          ...(leaseId != null ? { controlLeaseId: leaseId } : {}),
        },
        data,
      });
      return cleared.count === 1 ? current : undefined;
    });
    if (stopped) await recordComputerRunEnd(deps.prisma, stopped, "gone");
  }
}

/**
 * Stops a damaged sandbox when screen control cannot be revoked in-guest. Claims the row into
 * `suspending` before calling `stop` so a delayed retry cannot stop a sandbox that Start has
 * already resumed. Callers with `clearGoneRef: false` already hold the lifecycle boot claim.
 */
async function stopDamagedSandboxForRevoke(
  deps: { prisma: PrismaClient; sandbox: SandboxProvider | undefined },
  computer: {
    id: string;
    homeKey: string;
    kind: string;
    providerRef: string | null;
    runningSince?: Date | null;
  },
  ref: ReturnType<typeof toComputerRef>,
  context: AdapterContext,
  leaseId: string | undefined,
  error: unknown,
  opts?: { clearGoneRef?: boolean },
): Promise<void> {
  if (opts?.clearGoneRef === false) {
    try {
      await deps.sandbox?.stop?.(ref, context, { discardUnsaved: true });
    } catch (stopError) {
      if (!isSandboxGoneError(stopError)) throw stopError;
    }
    return;
  }

  const claimAt = new Date();
  const claim = await deps.prisma.$transaction(async (tx) => {
    await lockRows(tx, { computers: computer.id });
    const current = await loadComputer(tx, computer.id);
    if (
      !current ||
      current.providerRef !== computer.providerRef ||
      current.kind !== computer.kind ||
      (leaseId != null && current.controlLeaseId !== leaseId) ||
      current.state === "stopped"
    ) {
      return { kind: "released" as const };
    }
    if (current.state === "booting" || current.state === "suspending") {
      return { kind: "busy" as const };
    }
    const updated = await tx.computer.updateMany({
      where: {
        id: computer.id,
        providerRef: computer.providerRef,
        state: current.state,
        ...(leaseId != null ? { controlLeaseId: leaseId } : {}),
      },
      // Park the lease on the suspending claim so concurrent expireComputerControl calls see
      // controlHolder="none" + epoch expiry and return early without advancing updatedAt.
      data: {
        state: "suspending",
        updatedAt: claimAt,
        ...(leaseId != null ? { controlHolder: "none", controlLeaseExpiresAt: new Date(0) } : {}),
      },
    });
    return updated.count === 1
      ? { kind: "claimed" as const, current }
      : { kind: "released" as const };
  });

  if (claim.kind === "released") return;
  if (claim.kind === "busy") throw error;

  let stopGone = false;
  try {
    await deps.sandbox?.stop?.(ref, context, { discardUnsaved: true });
  } catch (stopError) {
    if (isSandboxGoneError(stopError)) {
      stopGone = true;
    } else {
      await bestEffort(
        "restore computer state after failed damaged stop",
        deps.prisma.computer.updateMany({
          where: { id: computer.id, state: "suspending", updatedAt: claimAt },
          data: {
            state: claim.current.state,
            ...(leaseId != null
              ? {
                  controlHolder: claim.current.controlHolder,
                  controlLeaseExpiresAt: claim.current.controlLeaseExpiresAt,
                }
              : {}),
          },
        }),
      );
      throw stopError;
    }
  }

  getLogger().warn(
    `computer ${computer.id} sandbox ${computer.providerRef} is ${stopGone ? "gone" : "damaged"}`,
    { error },
  );
  const where = {
    id: computer.id,
    providerRef: computer.providerRef,
    state: "suspending",
    updatedAt: claimAt,
  };
  // Unpark controlHolder once stopped so a retry can finish releaseUserControl if it fails.
  const unpark = leaseId != null ? { controlHolder: claim.current.controlHolder } : {};
  const finalized = await (stopGone
    ? deps.prisma.$transaction(async (tx) =>
        tx.computer.updateMany({
          where,
          data: {
            ...(await lostComputerDiskUpdate(tx, claim.current, { control: "keep" })),
            ...unpark,
          },
        }),
      )
    : deps.prisma.computer.updateMany({
        where,
        data: { ...stoppedComputer({ machine: "kept", control: "keep" }), ...unpark },
      }));
  if (finalized.count === 1) {
    await recordComputerRunEnd(deps.prisma, claim.current, stopGone ? "gone" : "stopped");
  }
}

type ControlDeps = {
  prisma: PrismaClient;
  sandbox: SandboxProvider;
  jobs: JobPublisher;
  events: ThreadEvents;
};

/** End this lease: the provider stops taking its input, then the holder row is cleared. */
export async function releaseComputerControlLease(
  deps: ControlDeps,
  computer: Parameters<typeof revokeScreenControl>[1] & { spaceId: string },
  botId: string | null,
  leaseId: string,
  context: AdapterContext,
  reason: "released" | "expired" | "done" | "skipped",
): Promise<boolean> {
  await revokeScreenControl(deps, computer, context, leaseId);
  const released = await deps.events.releaseUserControl({
    spaceId: computer.spaceId,
    computerId: computer.id,
    botId,
    leaseId,
    reason,
  });
  if (!released) return false;
  await deps.jobs
    .cancel(computerControlExpireJobKey(computer.id, leaseId))
    .catch((error) => getLogger().error("computer control expiry cancellation", error));
  return true;
}

/**
 * Maintenance that clears a person's control itself ends the teaching recording made under it,
 * as every other way of ending control does.
 */
export async function endTeachingWithLease(
  deps: { events: Pick<ThreadEvents, "draftRecordingsOfLease"> },
  spaceId: string,
  leaseId: string | null,
): Promise<void> {
  if (!leaseId) return;
  await deps.events.draftRecordingsOfLease({ spaceId, leaseId });
}

export function controlExpiryContext(computer: {
  spaceId: string;
  userId: string;
  controlBotId: string | null;
}): AdapterContext {
  return {
    operationId: "computer.control-expire",
    traceId: "computer.control-expire",
    spaceId: computer.spaceId,
    userId: computer.userId,
    ...(computer.controlBotId ? { botId: computer.controlBotId } : {}),
    signal: new AbortController().signal,
  };
}

/**
 * Start owns the spent lease until the guest can revoke it, including during boot reclaim.
 * A restart that aborts after parking control leaves it on a suspending row; only an abandoned
 * claim may be taken over, while a live suspending claim keeps its parked lease. A failed
 * teardown during Reset leaves a parked lease on an error row for the retry to resume or replace.
 */
export function revokeOnResume(computer: {
  state: string;
  controlHolder: string;
  controlLeaseExpiresAt: Date | null;
  updatedAt?: Date | null;
}): boolean {
  if (computer.controlLeaseExpiresAt?.getTime() !== 0) return false;
  if (computer.state === "booting") return true;
  if (computer.controlHolder !== "none") return false;
  if (computer.state === "stopped" || computer.state === "suspended" || computer.state === "error")
    return true;
  return computer.state === "suspending" && isAbandonedLifecycleClaim(computer.updatedAt);
}

/** Ends a lease its page stopped renewing; a renewed one is checked again when it would lapse. */
export async function expireComputerControl(
  deps: ControlDeps,
  computerId: string,
  leaseId: string,
  now = new Date(),
): Promise<boolean> {
  const computer = await deps.prisma.computer.findUnique({ where: { id: computerId } });
  if (!computer || computer.controlLeaseId !== leaseId) return false;
  // A repair or reclaim carries the parked lease through destruction. Even a no-op expiry
  // would advance updatedAt and invalidate the repair or Start claim.
  if (
    revokeOnResume(computer) ||
    (computer.state === "suspending" &&
      computer.controlHolder === "none" &&
      computer.controlLeaseExpiresAt?.getTime() === 0)
  )
    return false;
  if (computer.controlLeaseExpiresAt && computer.controlLeaseExpiresAt.getTime() > now.getTime()) {
    await scheduleComputerControlExpiry(
      deps.jobs,
      computer.id,
      leaseId,
      computer.controlLeaseExpiresAt,
    );
    return false;
  }
  // A live Start owns the booting updatedAt stamp; defer expiry until the boot settles so
  // marking the lease spent does not invalidate its activation or rollback writes.
  if (
    computer.state === "booting" &&
    !isAbandonedLifecycleClaim(computer.updatedAt, now.getTime())
  ) {
    await scheduleComputerControlExpiry(
      deps.jobs,
      computer.id,
      leaseId,
      new Date(now.getTime() + CONTROL_BOOT_DEFER_MS),
    );
    return false;
  }
  // Mark the lease spent so neither input nor a heartbeat revives it, but keep it on the row:
  // the bot treats the screen as the person's until the provider has stopped their input. A
  // heartbeat that renewed the lease since the read above keeps it.
  const claimed = await deps.prisma.computer.updateMany({
    where: {
      id: computer.id,
      controlLeaseId: leaseId,
      state: computer.state,
      ...(computer.state === "booting" ? { updatedAt: computer.updatedAt } : {}),
      OR: [{ controlLeaseExpiresAt: null }, { controlLeaseExpiresAt: { lte: now } }],
    },
    data: {
      controlLeaseExpiresAt: new Date(0),
      ...(computer.state === "booting" ? { updatedAt: computer.updatedAt } : {}),
    },
  });
  if (claimed.count !== 1) {
    const renewed = await deps.prisma.computer.findUnique({ where: { id: computer.id } });
    if (
      renewed?.controlLeaseId === leaseId &&
      renewed.controlLeaseExpiresAt &&
      renewed.controlLeaseExpiresAt > now
    ) {
      await scheduleComputerControlExpiry(
        deps.jobs,
        computer.id,
        leaseId,
        renewed.controlLeaseExpiresAt,
      );
    }
    return false;
  }
  return releaseComputerControlLease(
    deps,
    computer,
    computer.controlBotId,
    leaseId,
    controlExpiryContext(computer),
    "expired",
  );
}
