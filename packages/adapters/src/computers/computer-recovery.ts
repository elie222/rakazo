import type { AdapterContext, ComputerRef, SandboxProvider } from "@rakazo/adapter-kit";
import type { ComputerState } from "@rakazo/contracts";
import { COMPUTER_RECOVERY_REQUIRED_ERROR } from "@rakazo/contracts";
import { anySignal, deadlineSignal, RELEASED_CONTROL, stoppedComputer } from "@rakazo/core";
import type { PrismaClient, runsOnComputer, ThreadEvents } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { mayHaveRefusedSaveOnDisk } from "./computer-disk.js";
import {
  ComputerBusyError,
  hasLiveForeignRunLease,
  isAbandonedLifecycleClaim,
  keepBootClaim,
} from "./computer-execution-lease.js";
import { announceComputerStatus } from "./computer-status-events.js";
import { isSandboxDamagedError } from "./sandbox/sandbox-errors.js";
import { sandboxKindCapabilities } from "./sandbox/sandbox-kind-capabilities.js";

export class ComputerRecoveryRequiredError extends Error {
  constructor() {
    super(COMPUTER_RECOVERY_REQUIRED_ERROR);
    this.name = "ComputerRecoveryRequiredError";
  }
}

type DiskState = {
  id?: string;
  homeSaveLimit?: unknown;
  kind: string;
  providerRef: string | null;
  homeRevision?: string;
  homeRevisionAt?: Date | null;
  homeBackupPendingAt?: Date | null;
  homeStorageRevision?: string | null;
  homeDiskId?: string | null;
  restorePending?: boolean;
};

export function readComputerDiskState(prisma: Pick<PrismaClient, "computer">, computerId: string) {
  return prisma.computer.findUnique?.({
    where: { id: computerId },
    select: {
      homeRevision: true,
      homeRevisionAt: true,
      homeBackupPendingAt: true,
      homeSaveLimit: true,
      homeStorageRevision: true,
      homeDiskId: true,
      autoRecoveredAt: true,
    },
  });
}

async function readLockedComputerDisk(
  tx: Pick<PrismaClient, "$queryRaw" | "computer">,
  computerId: string,
) {
  await tx.$queryRaw`SELECT id FROM computers WHERE id = ${computerId} FOR UPDATE`;
  return readComputerDiskState(tx, computerId);
}

export async function lostComputerDiskUpdate(
  tx: Pick<PrismaClient, "$queryRaw" | "computer">,
  computer: DiskState & { id: string },
  ignorePendingAt?: Date,
) {
  const latest = await readLockedComputerDisk(tx, computer.id);
  const pending =
    ignorePendingAt && latest?.homeBackupPendingAt?.getTime() === ignorePendingAt.getTime()
      ? { homeBackupPendingAt: computer.homeBackupPendingAt }
      : {};
  const keepDisk = needsOriginalDisk({ ...computer, ...latest, ...pending });
  return {
    ...stoppedComputer({ machine: keepDisk ? "kept" : "gone", control: "release" }),
    ...(!keepDisk && pending),
  };
}

export function needsOriginalDisk(computer: DiskState) {
  return Boolean(
    computer.providerRef &&
      ((computer.homeRevision === "empty" && !computer.homeStorageRevision) ||
        mayHaveRefusedSaveOnDisk(computer) ||
        (computer.homeBackupPendingAt &&
          (!computer.homeRevisionAt || computer.homeBackupPendingAt > computer.homeRevisionAt))) &&
      !computer.homeDiskId &&
      !computer.restorePending &&
      sandboxKindCapabilities(computer.kind).serverHomeMount !== "always",
  );
}

/** Recovering a damaged local VM deletes its disk, so one with the only copy must be left alone. */
export function holdsOnlyLocalCopy(existing: DiskState, ref: ComputerRef | undefined) {
  return Boolean(
    ref &&
      !ref.fresh &&
      ref.providerRef === existing.providerRef &&
      ref.kind === existing.kind &&
      sandboxKindCapabilities(ref.kind).localResources &&
      needsOriginalDisk(existing),
  );
}

// Only a later save proves the machine worked again and earns another automatic recovery.
export function damageRecovery(
  computer: { homeRevisionAt: Date | null; autoRecoveredAt: Date | null },
  ref: ComputerRef,
) {
  const last = computer.autoRecoveredAt;
  if (last && !(computer.homeRevisionAt && computer.homeRevisionAt > last)) return "quarantine";
  return ref.fresh ? "destroy" : "stop";
}

/**
 * Takes the one automatic recovery a damaged computer gets until a later save shows it works
 * again, so one that comes back damaged is not stopped and started on every use.
 */
export async function claimAutoRecovery(
  prisma: PrismaClient,
  computer: { id: string; autoRecoveredAt: Date | null },
  claimStamp: Date,
): Promise<boolean> {
  const last = computer.autoRecoveredAt;
  const claimed = await prisma.computer.updateMany({
    where: { id: computer.id, state: "booting", updatedAt: claimStamp, autoRecoveredAt: last },
    data: { autoRecoveredAt: new Date(), updatedAt: claimStamp },
  });
  return claimed.count === 1;
}

export function provisionRollback(
  ref: ComputerRef | undefined,
  reconnecting: boolean,
  damaged: boolean,
) {
  // A failed reconnect does not own the live workspace. Only damage warrants stopping it.
  if (!ref || (reconnecting && !ref.fresh && !damaged)) return undefined;
  return ref;
}

export function failedProvision(
  existing: DiskState & { state: string; restorePending: boolean },
  input: {
    provisioned: ComputerRef | undefined;
    reconnecting: boolean;
    pendingRevoke: boolean;
    incomplete: boolean;
    damaged: boolean;
    unsafeStop: boolean;
    rollbackFailed: boolean;
    retainForRetry?: boolean;
  },
) {
  const { provisioned: ref, reconnecting, incomplete, damaged, unsafeStop, rollbackFailed } = input;
  // A rejected replacement still belongs to its cleanup job. Adopting it would lose the
  // original reference and let a later start import an empty home.
  const preserveOriginal = rollbackFailed && needsOriginalDisk(existing);
  const rejected = preserveOriginal && ref && needsWorkspaceRestore(existing, ref);
  // A failed cleanup normally leaves a replacement under its cleanup job. Take responsibility
  // for it when there was no live workspace, or when resuming it would be unsafe.
  const kept =
    input.retainForRetry ||
    (rollbackFailed && !preserveOriginal && (!reconnecting || (unsafeStop && ref?.fresh)))
      ? ref
      : undefined;
  const releaseControl = damaged && !rollbackFailed;
  let state: ComputerState;
  if (rejected || damaged || ((reconnecting || rollbackFailed) && unsafeStop)) {
    state = "quarantined";
  } else if (
    input.pendingRevoke &&
    ref &&
    !reconnecting &&
    !rollbackFailed &&
    !ref.fresh &&
    ref.providerRef === existing.providerRef &&
    ref.kind === existing.kind &&
    (existing.state === "stopped" || existing.state === "suspended")
  ) {
    // Rollback returned the same guest to sleep with its spent lease.
    state = existing.state;
  } else if (reconnecting && !existing.restorePending && !incomplete) {
    state = "running";
  } else {
    state = "error";
  }
  return {
    kept,
    releaseControl,
    data: {
      state,
      ...(kept
        ? {
            providerRef: kept.providerRef,
            kind: kept.kind,
            ownConnection: kept.ownConnection === true,
            restorePending: needsWorkspaceRestore(existing, kept),
          }
        : {}),
      // Never save an incomplete or damaged machine over the stored workspace.
      ...(incomplete || damaged ? { restorePending: true } : {}),
      ...(releaseControl ? RELEASED_CONTROL : {}),
    },
  };
}

export function needsWorkspaceRestore(
  existing: { providerRef: string | null; kind: string; restorePending: boolean },
  ref: ComputerRef,
) {
  return (
    existing.restorePending ||
    ref.fresh === true ||
    !existing.providerRef ||
    existing.providerRef !== ref.providerRef ||
    existing.kind !== ref.kind
  );
}

export function failedReplacementState(
  previous: string,
  phase: "saving" | "recreating" | "stopped",
  retained: boolean,
): ComputerState | undefined {
  // Once the stop committed, cleanup failures must not resurrect the old machine.
  if (phase === "stopped") return undefined;
  if (retained && (previous === "stopped" || previous === "suspended")) return previous;
  if (previous === "quarantined") return previous;
  if (previous === "running" && phase === "saving") return previous;
  return "error";
}

const ROLLBACK_TIMEOUT_MS = 30_000;

/** Only a fresh local VM with a unique, unpublished name is safe to remove after losing a claim. */
export async function destroyLostClaimLocalVm(
  sandbox: SandboxProvider,
  computer: ComputerRef,
  previousRef: string | null,
  context: AdapterContext,
) {
  if (
    !computer.fresh ||
    computer.providerRef === previousRef ||
    !sandboxKindCapabilities(computer.kind).localResources
  )
    return;
  const cleanupContext = { ...context, signal: deadlineSignal(ROLLBACK_TIMEOUT_MS) };
  await bestEffort(
    "destroy a fresh local VM whose boot claim was lost",
    sandbox.destroy(computer, cleanupContext),
  );
}

export async function rollbackProvisionedComputer(
  sandbox: SandboxProvider,
  computer: ComputerRef,
  context: AdapterContext,
  cause: unknown,
  retainForRetry: boolean,
  renew: () => Promise<boolean>,
  holdsOnlyCopy: boolean,
): Promise<unknown | undefined> {
  // Cancellation during provision must still allow cleanup.
  const finished = new AbortController();
  const lost = new AbortController();
  const signal = context.signal.aborted
    ? deadlineSignal(ROLLBACK_TIMEOUT_MS, lost.signal)
    : anySignal([context.signal, lost.signal]);
  const cleanupContext = { ...context, signal };
  const renewing = keepBootClaim(renew, finished.signal, lost);
  try {
    await bestEffort(
      "release screen during rollback",
      sandbox.releaseScreen?.(computer, cleanupContext),
    );
    signal.throwIfAborted();
    if (holdsOnlyCopy) {
      await sandbox.stop(computer, cleanupContext, { keepUnsaved: true });
    } else if (computer.fresh && !retainForRetry) {
      if (isSandboxDamagedError(cause)) {
        await sandbox.destroy(computer, cleanupContext, { discardUnsaved: true });
      } else {
        await sandbox.destroy(computer, cleanupContext);
      }
    } else if (cause instanceof ComputerBusyError) {
      try {
        await sandbox.stop(computer, cleanupContext, { keepUnsaved: true });
      } catch {
        signal.throwIfAborted();
        await sandbox.destroy(computer, cleanupContext);
      }
    } else {
      // Nothing on a damaged computer can be read, so only the provider's last good copy is left.
      if (isSandboxDamagedError(cause)) {
        await sandbox.stop(computer, cleanupContext, { discardUnsaved: true });
      } else {
        await sandbox.stop(computer, cleanupContext, { keepUnsaved: true });
      }
    }
    return undefined;
  } catch (error) {
    return error;
  } finally {
    // Join an in-flight renewal before recording failure against the final stamp.
    finished.abort();
    await renewing;
  }
}

type AbandonedBootCandidate = Parameters<typeof runsOnComputer>[0] &
  DiskState & {
    id: string;
    spaceId: string;
    state: string;
    maintenanceId: string | null;
    updatedAt: Date;
    memberBotId?: string | null;
    userId?: string;
  };

/**
 * Moves a computer stuck in "booting" to "error" once its claim is past BOOT_CLAIM_STALE_MS and
 * no live lease proves a start is still running.
 */
export async function recoverAbandonedBoot(
  deps: { prisma: PrismaClient; events?: ThreadEvents },
  computer: AbandonedBootCandidate | null | undefined,
  now = new Date(Date.now()),
): Promise<boolean> {
  if (
    computer?.state !== "booting" ||
    computer.maintenanceId !== null ||
    !isAbandonedLifecycleClaim(computer.updatedAt, now.getTime())
  ) {
    return false;
  }
  if (
    computer.scope !== "team" &&
    (await hasLiveForeignRunLease(deps.prisma, computer, undefined, now))
  ) {
    return false;
  }
  const needsRestore =
    !needsOriginalDisk(computer) && !sandboxKindCapabilities(computer.kind).refNamesLatestDisk;
  const recovered = await deps.prisma.computer.updateMany({
    where: {
      id: computer.id,
      state: "booting",
      maintenanceId: null,
      updatedAt: computer.updatedAt,
      executionLeases: { none: { expiresAt: { gt: now } } },
    },
    data: {
      state: "error",
      ...(needsRestore ? { restorePending: true } : {}),
      updatedAt: new Date(Math.max(now.getTime(), computer.updatedAt.getTime() + 1)),
    },
  });
  if (recovered.count !== 1) return false;
  getLogger().warn("computer.abandoned_boot_recovered", {
    "computer.id": computer.id,
    provider: computer.kind,
  });
  if (deps.events) {
    await bestEffort(
      "announce failed computer boot",
      announceComputerStatus({ prisma: deps.prisma, events: deps.events }, computer, "error"),
    );
  }
  return true;
}
