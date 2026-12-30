import { randomUUID } from "node:crypto";
import type { ComputerRef } from "@rakazo/adapter-kit";
import { SandboxMemoryFullError } from "@rakazo/adapter-kit";
import type { ComputerState } from "@rakazo/contracts";
import { COMPUTER_RECOVERY_REQUIRED_ERROR } from "@rakazo/contracts";
import { RELEASED_CONTROL, stoppedComputer } from "@rakazo/core";
import type { PrismaClient, runsOnComputer, ThreadEvents } from "@rakazo/db";
import { lockRows } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { mayHaveRefusedSaveOnDisk } from "./computer-disk.js";
import { hasLiveForeignRunLease, isAbandonedLifecycleClaim } from "./computer-execution-lease.js";
import { announceComputerStatus } from "./computer-status-events.js";
import { sandboxKindCapabilities } from "./sandbox/sandbox-kind-capabilities.js";

type PendingCreate = { pendingCreateKey: string | null; pendingCreateTemplate: string | null };

/** Retire the nonce before setup can fail and destroy the returned machine, so a
 * deliberate replacement gets a new one. Only an unanswered start survives the worker. */
export function pendingComputerCreate(
  current: PendingCreate,
  save: (next: PendingCreate) => Promise<void>,
) {
  return {
    async begin({ template, afterRefusal }: { template?: string; afterRefusal?: boolean }) {
      if (current.pendingCreateKey && !afterRefusal)
        return {
          key: current.pendingCreateKey,
          template: current.pendingCreateTemplate ?? undefined,
        };
      const key = randomUUID();
      const next = { pendingCreateKey: key, pendingCreateTemplate: template ?? null };
      await save(next);
      current = next;
      return { key, template };
    },
    async finish() {
      if (!current.pendingCreateKey) return;
      const cleared = { pendingCreateKey: null, pendingCreateTemplate: null };
      await save(cleared);
      current = cleared;
    },
  };
}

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
      restorePending: true,
      autoRecoveredAt: true,
    },
  });
}

async function readLockedComputerDisk(
  tx: Pick<PrismaClient, "$queryRaw" | "computer">,
  computerId: string,
) {
  await lockRows(tx, { computers: computerId });
  return readComputerDiskState(tx, computerId);
}

/**
 * The stopped-row update for a machine its provider lost. Must run in the transaction that writes
 * it: refusals preserve updatedAt, so the row is locked and re-read before deciding whether the
 * reference has to stay because its disk holds the only current copy.
 */
export async function lostComputerDiskUpdate(
  tx: Pick<PrismaClient, "$queryRaw" | "computer">,
  computer: DiskState & { id: string },
  opts: { control: "keep" | "release"; ignorePendingAt?: Date },
) {
  const { ignorePendingAt } = opts;
  const latest = await readLockedComputerDisk(tx, computer.id);
  const pending =
    ignorePendingAt && latest?.homeBackupPendingAt?.getTime() === ignorePendingAt.getTime()
      ? { homeBackupPendingAt: computer.homeBackupPendingAt }
      : {};
  const keepDisk = needsOriginalDisk({ ...computer, ...latest, ...pending });
  return {
    ...stoppedComputer({ machine: keepDisk ? "kept" : "gone", control: opts.control }),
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
    error?: unknown;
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
  } else if (
    input.error instanceof SandboxMemoryFullError &&
    (existing.state === "stopped" || existing.state === "suspended")
  ) {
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
