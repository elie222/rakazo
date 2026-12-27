import type {
  AdapterContext,
  AgentHomeStore,
  JobPublisher,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import { computerControlExpireJobKey } from "@rakazo/adapter-kit";
import type { ComputerUpdate } from "@rakazo/contracts";
import { RELEASED_CONTROL, stoppedComputer } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  computerServesBot,
  Prisma,
  recordComputerRunEnd,
  retryWhileDatabaseUnavailable,
  runAsSystem,
  runsOnComputer,
  spaceTakesWork,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { removeAgentHome } from "../storage/home.js";
import { RemoteDiskAgentHomeStore } from "../storage/home-remote-disk.js";
import { EMPTY_SAVED_HOME } from "../storage/home-versions.js";
import {
  ComputerBusyError,
  computerReplacementRuns,
  hasForeignExecutionLease,
  isAbandonedLifecycleClaim,
} from "./computer-execution-lease.js";
import {
  ComputerRecoveryRequiredError,
  failedReplacementState,
  needsOriginalDisk,
} from "./computer-recovery.js";
import { checkpointComputerWorkspace } from "./computer-workspace.js";
import { isSandboxGoneError } from "./sandbox/sandbox-errors.js";
import {
  clearInactiveUserComputerControl,
  endTeachingWithLease,
  expireComputerControl,
  hasActiveComputerControl,
  holdsUserControl,
  revokeOnResume,
  revokeScreenControl,
} from "./screens/computer-control.js";
import { toComputerRef } from "./screens/computer-support.js";

export interface ComputerLifecycleDeps {
  prisma: PrismaClient;
  sandbox: SandboxProvider;
  home: AgentHomeStore;
  jobs: JobPublisher;
  events: ThreadEvents;
  dataDir?: string;
}

export type ComputerUpdateProgress = (
  stage: Exclude<ComputerUpdate["stage"], "preparing">,
) => Promise<void>;

/** The computer's Space is being deleted, so it takes no maintenance until that ends. */
export class ComputerSpaceDeletingError extends ComputerBusyError {}

/** Only retry a fenced write. A failed rollback must not hide the original failure. */
export async function rollbackSuspension(computerId: string, release: () => Promise<unknown>) {
  try {
    await retryWhileDatabaseUnavailable(release, { source: "computer.suspension_rollback" });
  } catch (rollbackError) {
    getLogger().error("computer.suspension_rollback_failed", rollbackError, {
      "computer.id": computerId,
    });
  }
}

/** `erase` also deletes the saved home, so the replacement starts empty. */
export type ComputerReplaceMode = "recover" | "reset" | "update" | "erase";

export async function retireComputer(
  deps: ComputerLifecycleDeps,
  computerId: string,
  mode: ComputerReplaceMode,
  context: AdapterContext,
  onProgress?: ComputerUpdateProgress,
  options?: { handBackIdleTakeover?: boolean; requireAssignedBot?: boolean },
): Promise<void> {
  let existing = await deps.prisma.computer.findUniqueOrThrow({ where: { id: computerId } });
  if (existing.maintenanceId && existing.maintenanceId !== context.operationId)
    throw new ComputerBusyError();
  const botId = context.botId;
  if (!botId) throw new Error("computer replacement requires a bot id");
  // Only the person holding the screen can hand it back by resetting; another member's
  // session is never claimed out from under them.
  const handBackIdleTakeover =
    options?.handBackIdleTakeover === true &&
    existing.controlHolder === "user" &&
    existing.controlBotId === botId &&
    holdsUserControl(existing, context.userId);
  const retained = mode !== "update" && revokeOnResume(existing) && existing.state !== "booting";
  if (
    !retained &&
    !handBackIdleTakeover &&
    existing.controlLeaseId &&
    !hasActiveComputerControl(existing)
  ) {
    const expired = await expireComputerControl(deps, existing.id, existing.controlLeaseId);
    existing = await deps.prisma.computer.findUniqueOrThrow({ where: { id: computerId } });
    // Failed provider revoke keeps the lease for retry; do not wipe it and continue reset.
    if (!expired && existing.controlLeaseId && !hasActiveComputerControl(existing)) {
      if (existing.state === "suspending") throw new ComputerBusyError();
      throw new Error("computer control revocation is still in progress");
    }
  }
  // Orphaned controlHolder=user with no lease id can be cleared for reset/recover.
  if (
    !handBackIdleTakeover &&
    existing.controlHolder === "user" &&
    !hasActiveComputerControl(existing) &&
    !existing.controlLeaseId
  ) {
    await clearInactiveUserComputerControl(deps.prisma, existing.id);
    existing = await deps.prisma.computer.findUniqueOrThrow({ where: { id: computerId } });
    if (existing.controlHolder === "user" && !hasActiveComputerControl(existing)) {
      throw new Error("computer control revocation is still in progress");
    }
  }
  if (hasActiveComputerControl(existing) && !handBackIdleTakeover) {
    throw new ComputerBusyError();
  }
  // Reset is the in-product recovery for a hung suspend, and Erase replaces any computer. Recover
  // and update still refuse so they cannot destroy a computer that is only stuck.
  if (existing.state === "suspending" && mode !== "reset" && mode !== "erase") {
    throw new ComputerBusyError();
  }
  // Allow Reset on a stale "booting" or "suspending" row unless another bot still holds a live
  // lease. Dedicated computers never create an execution-lease row, so the foreign-lease check
  // alone cannot see an in-flight dedicated boot or idle stop. Refuse claim stamps younger than
  // an execution-lease TTL (not merely the boot-wait poll) so a slow dedicated provision or
  // suspend is not destroyed mid-flight. Also refuse while a run still uses the computer —
  // before claiming suspending — so rollback cannot bump @updatedAt under an in-flight boot.
  if (existing.state === "booting" || existing.state === "suspending") {
    if (await hasForeignExecutionLease(deps.prisma, computerId, botId)) {
      throw new ComputerBusyError();
    }
    if (!isAbandonedLifecycleClaim(existing.updatedAt)) {
      throw new ComputerBusyError();
    }
    const activeBootRun = await deps.prisma.run.findFirst({
      where: {
        ...computerReplacementRuns(),
        AND: [runsOnComputer(existing)],
      },
      select: { id: true },
    });
    if (activeBootRun) throw new ComputerBusyError();
  }

  const previousState = existing.state;
  const previousControl = handBackIdleTakeover
    ? {
        controlHolder: "user" as const,
        controlLeaseId: existing.controlLeaseId,
        controlLeaseExpiresAt: existing.controlLeaseExpiresAt,
        controlBotId: existing.controlBotId,
        controlUserId: existing.controlUserId,
      }
    : null;
  const now = new Date();
  const claimStamp = new Date(Math.max(now.getTime(), existing.updatedAt.getTime() + 1));
  // Nothing is torn down or provisioned in a Space being deleted except by the deletion. Its lock
  // comes before the computer row, so a claim committing meanwhile is seen.
  const claimed = await deps.prisma.$transaction(async (tx) => {
    if (!(await spaceTakesWork(tx, existing.spaceId))) throw new ComputerSpaceDeletingError();
    // A mode switch holds the same row until its assignment reservation is visible.
    if (options?.requireAssignedBot)
      await tx.$queryRaw`SELECT id FROM computers WHERE id = ${computerId} FOR UPDATE`;
    return tx.computer.updateMany({
      where: {
        id: computerId,
        state: previousState,
        maintenanceId: existing.maintenanceId ?? null,
        ...(options?.requireAssignedBot
          ? { AND: [computerServesBot(botId, { computerSwitching: false })] }
          : {}),
        // CAS the booting/suspending stamp so a concurrent live claim cannot be overwritten.
        ...(previousState === "booting" || previousState === "suspending"
          ? { updatedAt: existing.updatedAt }
          : {}),
        executionLeases: {
          none: {
            // A stopped run keeps its lease while it saves, and that save must not outlive an erase.
            // On a Team Computer the caller holds this bot's only lease.
            ...(mode === "erase" && existing.scope !== "team" ? {} : { botId: { not: botId } }),
            expiresAt: { gt: now },
          },
        },
        ...(handBackIdleTakeover
          ? {
              controlHolder: "user" as const,
              controlBotId: botId,
              controlLeaseId: existing.controlLeaseId,
            }
          : {
              OR: [
                { controlHolder: { not: "user" } },
                { controlLeaseId: null },
                { controlLeaseExpiresAt: null },
                { controlLeaseExpiresAt: { lte: now } },
              ],
            }),
      },
      data: {
        state: "suspending",
        updatedAt: claimStamp,
        ...(handBackIdleTakeover
          ? {
              ...RELEASED_CONTROL,
            }
          : {}),
      },
    });
  });
  if (claimed.count !== 1) throw new ComputerBusyError();
  const releaseClaim = () =>
    rollbackSuspension(computerId, () =>
      deps.prisma.computer.updateMany({
        where: { id: computerId, state: "suspending", updatedAt: claimStamp },
        data: { state: previousState, ...previousControl },
      }),
    );
  // Re-check after the claim in case a run started between the pre-check and CAS. Under this
  // operation's maintenance reservation, runs that arrived later wait for it without touching
  // the computer, so only a live lease means one is still using it.
  const recheckAt = new Date();
  const inUse = await (async () => {
    if (existing.maintenanceId === context.operationId) {
      return (
        (await deps.prisma.computerExecutionLease.findFirst({
          where: { computerId, expiresAt: { gt: recheckAt } },
          select: { id: true },
        })) ??
        (await deps.prisma.run.findFirst({
          where: {
            status: { in: ["leased", "running"] },
            computerUseStartedAt: { not: null },
            leaseExpiresAt: { gt: recheckAt },
            AND: [runsOnComputer(existing)],
          },
          select: { id: true },
        }))
      );
    }
    return deps.prisma.run.findFirst({
      where: {
        ...computerReplacementRuns(),
        AND: [runsOnComputer(existing)],
      },
      select: { id: true },
    });
  })().catch(async (error) => {
    await releaseClaim();
    throw error;
  });
  if (inUse) {
    await releaseClaim();
    throw new ComputerBusyError();
  }

  if (previousControl?.controlLeaseId && existing.providerRef) {
    try {
      await revokeScreenControl(
        deps,
        existing,
        context,
        previousControl.controlLeaseId,
        // The activation compare still names this providerRef; the replacement
        // overwrites it. Clearing it here would strand the in-flight claim.
        { clearGoneRef: false },
      );
    } catch (error) {
      getLogger().error("release own takeover before maintenance", error);
      await releaseClaim();
      throw new ComputerBusyError();
    }
    await deps.jobs
      .cancel(computerControlExpireJobKey(computerId, previousControl.controlLeaseId))
      .catch((error) => {
        getLogger().error("computer control expiry cancellation", error);
      });
  }
  if (previousControl) {
    // The hand back is final now; a teaching recording made under it ends with it.
    await endTeachingWithLease(deps, existing.spaceId, previousControl.controlLeaseId).catch(
      (error) => getLogger().error("end teaching with maintenance hand back", error),
    );
    try {
      const bot = await deps.prisma.bot.findFirst({
        where: { id: botId },
        select: { thread: { select: { id: true } } },
      });
      if (bot?.thread) {
        await deps.events.append({
          spaceId: context.spaceId,
          threadId: bot.thread.id,
          botId,
          type: "computer.takeover.released",
          payload: {
            holder: "none",
            leaseId: previousControl.controlLeaseId,
            reason: "released",
          },
        });
      }
    } catch (error) {
      getLogger().error("maintenance takeover release event", error);
    }
  }

  const oldRef = existing.providerRef ? toComputerRef(existing) : null;
  // Until teardown starts the old computer is still running, so a failure before then leaves it
  // running, and a later Recover tries to save its work first.
  let phase: "saving" | "recreating" | "stopped" = "saving";
  try {
    // Retry the checkpoint even after an earlier update left the row in error.
    if (oldRef && (mode === "update" || (existing.state === "running" && mode === "recover"))) {
      // Recover may skip a save that fails while exporting, whether the computer or the staging
      // disk fails it, and a mounted home's save, whose files stay on the server. Once an export
      // is done, failing to store or record it stops Recover instead: the computer still holds
      // the work.
      await onProgress?.("saving");
      const checkpointedAt = new Date();
      let revision: string | undefined;
      let exported = false;
      try {
        revision = await checkpointComputerWorkspace(
          deps.home,
          deps.sandbox,
          existing.homeKey,
          oldRef,
          context,
          {
            prisma: deps.prisma,
            computer: existing,
            trigger: "replacement",
            onExported: () => {
              exported = true;
            },
          },
        );
      } catch (error) {
        if (exported || (!isSandboxGoneError(error) && mode !== "recover")) throw error;
        if (mode === "update") {
          const latest = await deps.prisma.computer.findUnique?.({ where: { id: computerId } });
          if (needsOriginalDisk(latest ?? existing)) throw new ComputerRecoveryRequiredError();
        }
        getLogger().warn("computer.checkpoint_skipped", {
          "computer.id": computerId,
          "bot.id": botId,
          action: mode,
          "error.type": error instanceof Error ? error.name : "UnknownFailure",
          homeRevisionAt: existing.homeRevisionAt,
          reason: isSandboxGoneError(error) ? "sandbox_gone" : "checkpoint_failed",
        });
      }
      // A boot during export invalidates the snapshot before it can be committed.
      if (exported && revision === undefined) throw new ComputerBusyError();
      if (revision !== undefined) {
        const recorded = await deps.prisma.computer.updateMany({
          where: { id: computerId, state: "suspending", updatedAt: claimStamp },
          data: { homeRevision: revision, homeRevisionAt: checkpointedAt, updatedAt: claimStamp },
        });
        if (recorded.count !== 1) throw new ComputerBusyError();
      }
    }
    await onProgress?.("recreating");
    phase = "recreating";
    if (oldRef) {
      try {
        await deps.sandbox.releaseScreen?.(oldRef, context);
      } catch {
        getLogger().warn("computer.screen_release_failed", { "computer.id": computerId });
      }
      try {
        await (mode === "recover" || mode === "erase"
          ? deps.sandbox.destroy(oldRef, context, {
              discardUnsaved: true,
              ...(mode === "erase" && { requireRemoval: true }),
            })
          : deps.sandbox.destroy(oldRef, context));
      } catch (error) {
        // Recover too: dropping the reference would orphan a sandbox that may still run.
        if (!isSandboxGoneError(error)) throw error;
      }
    }
    if (mode === "erase") {
      if (deps.home instanceof RemoteDiskAgentHomeStore)
        await deps.home.revokeActiveMountToken(existing.homeKey, context);
      await runAsSystem("forget an erased computer's saved versions", () =>
        deps.prisma.computerHomeVersion.deleteMany({ where: { computerId } }),
      );
      // Clear saved-home references while still holding the `suspending` claim so neither a
      // concurrent reader (re-downloading the old archive) nor a concurrent boot (mounting the
      // local folder mid-removal) can race with `removeAgentHome`.
      const cleared = await deps.prisma.computer.updateMany({
        where: {
          id: computerId,
          state: "suspending",
          updatedAt: claimStamp,
          maintenanceId: existing.maintenanceId ?? null,
        },
        data: { ...EMPTY_SAVED_HOME, updatedAt: claimStamp },
      });
      if (cleared.count !== 1) throw new ComputerBusyError();
      await removeAgentHome(deps.home, existing.homeKey, deps.dataDir);
    }
    const stopped = await deps.prisma.computer.updateMany({
      where: {
        id: computerId,
        state: "suspending",
        updatedAt: claimStamp,
        maintenanceId: existing.maintenanceId ?? null,
      },
      data: {
        ...stoppedComputer({ machine: "gone", control: "release" }),
        // The replacement is a new machine; damage to the old one is no reason to hold it back.
        autoRecoveredAt: null,
        restoreRetryAt: null,
        homeSaveLimit: Prisma.DbNull,
        diskUsedBytes: null,
        diskFreeBytes: null,
        diskDismissedPercent: null,
        updatedAt: claimStamp,
      },
    });
    if (stopped.count !== 1) throw new ComputerBusyError();
    phase = "stopped";
    await recordComputerRunEnd(deps.prisma, existing, "replaced");
    await endTeachingWithLease(deps, existing.spaceId, existing.controlLeaseId);
  } catch (error) {
    const failedState = failedReplacementState(previousState, phase, retained);
    if (!failedState) throw error;
    await rollbackSuspension(computerId, () =>
      deps.prisma.computer.updateMany({
        where: {
          id: computerId,
          state: "suspending",
          updatedAt: claimStamp,
          maintenanceId: existing.maintenanceId ?? null,
        },
        data: { state: failedState },
      }),
    );
    throw error;
  }
}
