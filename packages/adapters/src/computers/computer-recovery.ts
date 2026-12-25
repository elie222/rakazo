import type { ComputerRef } from "@rakazo/adapter-kit";
import type { ComputerState } from "@rakazo/contracts";
import { COMPUTER_RECOVERY_REQUIRED_ERROR } from "@rakazo/contracts";
import { RELEASED_CONTROL } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { mayHaveRefusedSaveOnDisk } from "./computer-disk.js";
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

/**
 * What to record for a machine its provider lost: the reference stays when its disk held the
 * only current copy. Reads the row again, because a save can be refused after `computer` was read.
 */
export async function lostMachine(
  prisma: PrismaClient,
  computer: DiskState & { id: string },
  overrides?: Pick<DiskState, "homeBackupPendingAt">,
): Promise<"kept" | "gone"> {
  const current = await prisma.computer.findUnique({ where: { id: computer.id } });
  return needsOriginalDisk({ ...(current ?? computer), ...overrides }) ? "kept" : "gone";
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
