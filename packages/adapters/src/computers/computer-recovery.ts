import type { AdapterContext, ComputerRef, SandboxProvider } from "@rakazo/adapter-kit";
import type { ComputerState } from "@rakazo/contracts";
import { abortableDelay, anySignal, deadlineSignal, RELEASED_CONTROL } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { BOOT_CLAIM_STALE_MS, ComputerBusyError } from "./computer-execution-lease.js";
import { isSandboxDamagedError } from "./sandbox/sandbox-errors.js";
import { sandboxKindCapabilities } from "./sandbox/sandbox-kind-capabilities.js";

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
  existing: { state: string; providerRef: string | null; kind: string; restorePending: boolean },
  input: {
    provisioned: ComputerRef | undefined;
    reconnecting: boolean;
    pendingRevoke: boolean;
    incomplete: boolean;
    damaged: boolean;
    unsafeStop: boolean;
    rollbackFailed: boolean;
    retainForRetry?: boolean;
    reclaimed: boolean;
  },
) {
  const { provisioned: ref, reconnecting, incomplete, damaged, unsafeStop, rollbackFailed } = input;
  // A failed cleanup normally leaves a replacement under its cleanup job. Take responsibility
  // for it when there was no live workspace, or when resuming it would be unsafe.
  const kept =
    input.retainForRetry || (rollbackFailed && (!reconnecting || (unsafeStop && ref?.fresh)))
      ? ref
      : undefined;
  const releaseControl = damaged && !rollbackFailed;
  let state: ComputerState;
  if (damaged || ((reconnecting || rollbackFailed) && unsafeStop)) {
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
            restorePending: needsWorkspaceRestore(existing, kept, input.reclaimed),
          }
        : {}),
      // Never save an incomplete or damaged machine over the stored workspace.
      ...(incomplete || damaged ? { restorePending: true } : {}),
      ...(releaseControl ? RELEASED_CONTROL : {}),
    },
  };
}

// A reclaimed boot may have died partway through restoring even the same machine.
export function needsWorkspaceRestore(
  existing: { providerRef: string | null; kind: string; restorePending: boolean },
  ref: ComputerRef,
  reclaimed: boolean,
) {
  return (
    reclaimed ||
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
): Promise<unknown | undefined> {
  // Cancellation during provision must still allow cleanup.
  const finished = new AbortController();
  const lost = new AbortController();
  const signal = context.signal.aborted
    ? deadlineSignal(ROLLBACK_TIMEOUT_MS, lost.signal)
    : anySignal([context.signal, lost.signal]);
  const cleanupContext = { ...context, signal };
  const renewing = keepRollbackClaim(renew, finished.signal, lost);
  try {
    await bestEffort(
      "release screen during rollback",
      sandbox.releaseScreen?.(computer, cleanupContext),
    );
    signal.throwIfAborted();
    if (computer.fresh && !retainForRetry) {
      if (isSandboxDamagedError(cause)) {
        await sandbox.destroy(computer, cleanupContext, { discardUnsaved: true });
      } else {
        await sandbox.destroy(computer, cleanupContext);
      }
    } else if (cause instanceof ComputerBusyError) {
      try {
        await sandbox.stop(computer, cleanupContext);
      } catch {
        signal.throwIfAborted();
        await sandbox.destroy(computer, cleanupContext);
      }
    } else {
      // Nothing on a damaged computer can be read, so only the provider's last good copy is left.
      if (isSandboxDamagedError(cause)) {
        await sandbox.stop(computer, cleanupContext, { discardUnsaved: true });
      } else {
        await sandbox.stop(computer, cleanupContext);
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

async function keepRollbackClaim(
  renew: () => Promise<boolean>,
  finished: AbortSignal,
  lost: AbortController,
) {
  try {
    while (!finished.aborted) {
      await abortableDelay(BOOT_CLAIM_STALE_MS / 5, finished);
      if (finished.aborted) return;
      // A stalled database must not leave provider calls running on an expired stamp.
      const expire = () => lost.abort(new ComputerBusyError());
      const timer = setTimeout(expire, BOOT_CLAIM_STALE_MS / 4);
      try {
        if (!(await renew())) expire();
      } finally {
        clearTimeout(timer);
      }
      if (lost.signal.aborted) return;
    }
  } catch (error) {
    lost.abort(error);
  }
}
