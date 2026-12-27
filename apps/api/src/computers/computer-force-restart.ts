import { computerControlExpireJobKey } from "@rakazo/adapter-kit";
import {
  assertComputerStartAllowance,
  ComputerBusyError,
  EXECUTION_LEASE_MS,
  endTeachingWithLease,
  hasLiveForeignRunLease,
  isAbandonedLifecycleClaim,
  isSandboxGoneError,
  needsOriginalDisk,
  rateLimitEnds,
  sandboxKindCapabilities,
  scheduleComputerSleep,
  toComputerRef,
} from "@rakazo/adapters";
import type { Actor, ComputerStatus } from "@rakazo/contracts";
import {
  ClientError,
  controlAfterPause,
  deadlineSignal,
  stoppedComputer,
  withAbort,
} from "@rakazo/core";
import {
  computerServesBot,
  expireComputerExecutionLeases,
  holdsLocalComputerMemory,
  IsolationError,
  recordComputerRunEnd,
  runsOnComputer,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { RouterDeps } from "../router.js";
import { computerContext } from "../routes/shared.js";
import {
  assertComputerRepairTarget,
  assertNotAnotherPersonsControl,
  computerStatus,
  getComputerBot,
  liveBotLeaseHolder,
  otherActiveRunOnComputer,
} from "./computer-control.js";
import { providerAllowsForceRestart } from "./computer-status.js";

/**
 * Whether a live run of this bot took over the computer while the restart booted it, so the
 * restart succeeded even though its own boot was refused as busy. Team runs prove it with the
 * execution lease and their actual run; dedicated runs with a live active run on this computer.
 */
async function sameBotRunWonBoot(
  deps: RouterDeps,
  actor: Actor,
  botId: string,
  target: { id: string },
): Promise<boolean> {
  const fresh = await getComputerBot(deps, actor, botId);
  const computer = fresh.computer;
  if (!computer || computer.id !== target.id || fresh.computerSwitching || computer.maintenanceId) {
    return false;
  }
  if (computer.scope === "team") {
    const holder = await liveBotLeaseHolder(deps.prisma, {
      computerId: computer.id,
      botId,
    });
    return (
      holder?.status === "running" && ["stopped", "booting", "running"].includes(computer.state)
    );
  }
  if (computer.state !== "booting" && computer.state !== "running") return false;
  const run = await deps.prisma.run.findFirst({
    where: {
      botId,
      status: "running",
      computerUseStartedAt: { not: null },
      leaseExpiresAt: { gt: new Date() },
      AND: [runsOnComputer(computer)],
    },
    select: { id: true },
  });
  return run !== null;
}

/**
 * Stop without checkpointing a guest that may be unresponsive. Boot normally resumes its
 * latest disk. Only confirmed machine loss clears the reference and restores the last save.
 * Fence the claim on the observed state and machine so a concurrent boot cannot be stopped.
 * Only abandoned boot or suspend claims can be reclaimed.
 */
export async function restartComputer(
  deps: RouterDeps,
  actor: Actor,
  bot: Awaited<ReturnType<typeof getComputerBot>>,
  expectedComputerId: string,
  bootNow: () => Promise<ComputerStatus>,
): Promise<ComputerStatus> {
  if (!bot.computer) throw new IsolationError();
  const computer = bot.computer;
  if (!providerAllowsForceRestart(computer)) {
    throw new ClientError("BAD_REQUEST", "This computer does not support force restart.");
  }
  assertComputerRepairTarget(computer.id, expectedComputerId);
  assertNotAnotherPersonsControl(computer, actor);
  if (computer.state === "quarantined") {
    throw new ClientError(
      "CONFLICT",
      "Computer is quarantined; recover it instead of restarting it",
    );
  }
  const previousState = computer.state;
  const previousStamp = computer.updatedAt;
  const previousFence = computer.controlFence;
  const previousControl = {
    controlHolder: computer.controlHolder,
    controlLeaseId: computer.controlLeaseId,
    controlLeaseExpiresAt: computer.controlLeaseExpiresAt,
    controlBotId: computer.controlBotId,
    controlUserId: computer.controlUserId,
  };
  const controlLeaseId = previousControl.controlLeaseId;
  const now = new Date();
  const bootClaim = previousState === "booting" || previousState === "suspending";
  if (bootClaim && !isAbandonedLifecycleClaim(previousStamp, now.getTime())) {
    throw new ClientError("CONFLICT", "Computer is busy");
  }
  if (bootClaim) {
    // A stale stamp can still belong to a slow dedicated boot whose run lease heartbeats, or a
    // Team boot still holding its execution lease. Never steal either; normal running restarts
    // skip this because they intentionally interrupt this bot's own work.
    const provisionStillLive =
      computer.scope === "team"
        ? previousState === "booting" &&
          (await deps.prisma.computerExecutionLease.findFirst({
            where: { computerId: computer.id, expiresAt: { gt: now } },
            select: { id: true },
          })) !== null
        : await hasLiveForeignRunLease(deps.prisma, computer);
    if (provisionStillLive) throw new ClientError("CONFLICT", "Computer is busy");
  }
  // Check before interrupting the guest. Boot checks again in case the allowance changed.
  await assertComputerStartAllowance(deps, computer);
  // This row may not name the local VM that holds its memory. Recording a stop would release that
  // memory, so start instead: it removes the orphan on its host, or refuses on any other.
  if (
    holdsLocalComputerMemory(
      computer,
      sandboxKindCapabilities(computer.kind).localResources === true,
    )
  )
    return bootNow();
  // Advance past the observed stamp so a second claim from the same read cannot also match,
  // even when the clock is still in that millisecond or behind the stored stamp.
  const claimStamp = new Date(Math.max(Date.now(), previousStamp.getTime() + 1));
  const parkedControl = { ...previousControl, ...controlAfterPause(controlLeaseId) };
  const claimed = await deps.prisma.computer.updateMany({
    where: {
      id: computer.id,
      state: previousState,
      providerRef: computer.providerRef,
      kind: computer.kind,
      // An update, recovery or reset reserves the computer; forcing a restart over it would
      // stop the machine out from under that operation and boot into its reservation.
      maintenanceId: null,
      controlFence: previousFence,
      controlHolder: previousControl.controlHolder,
      controlLeaseId,
      // The bot may have moved off this computer since the read above; never stop a machine
      // it no longer serves, even if the caller named it correctly at dialog-open time.
      AND: [computerServesBot(bot.id, { computerSwitching: false })],
      // Fence every claim on the read stamp: a restart or boot that completed meanwhile moved
      // it (even when it resumed the same machine and lease), and this stale request must
      // refuse instead of stopping that fresh session.
      updatedAt: previousStamp,
      executionLeases: {
        none: { botId: { not: bot.id }, expiresAt: { gt: now } },
      },
    },
    data: {
      state: "suspending",
      updatedAt: claimStamp,
      // Advance the control fence so a later restart is distinct even at the same stamp.
      controlFence: { increment: 1 },
      // Park any old screen control with the claim. Otherwise an ordinary expiry job for that
      // lease can clear the row (and move updatedAt) while the provider stop is running,
      // stranding the already-stopped guest behind a failed final write. Rollback restores it
      // if the stop is refused before the guest is stopped; the final write releases it.
      ...parkedControl,
    },
  });
  if (claimed.count !== 1) {
    throw new ClientError("CONFLICT", "Computer is busy");
  }
  // A workspace save can advance updatedAt during the stop. Allow half a lease like idle sleep
  // does for clock skew. The control fence distinguishes concurrent restarts within that window.
  const ownClaim = {
    id: computer.id,
    state: "suspending" as const,
    updatedAt: {
      gte: claimStamp,
      lt: new Date(claimStamp.getTime() + EXECUTION_LEASE_MS / 2),
    },
    providerRef: computer.providerRef,
    kind: computer.kind,
    maintenanceId: null,
    controlFence: previousFence + 1,
    ...parkedControl,
  };
  const restoreClaim = () =>
    deps.prisma.computer.updateMany({
      where: ownClaim,
      data: {
        state: previousState,
        updatedAt: previousStamp,
        ...previousControl,
      },
    });
  // The whole teardown is one rollback unit until the provider confirms the stop: any failure
  // before then restores the row it claimed, so a failed restart never leaves an orphaned
  // "suspending" claim blocking boots. After the stop lands, a failure must not restore the
  // old running state.
  let paused = false;
  let gone = false;
  let stopSignal: AbortSignal | undefined;
  let stopConfirmed = false;
  try {
    const otherRun = await otherActiveRunOnComputer(deps.prisma, computer.id, bot.id);
    if (otherRun) {
      throw new ClientError("CONFLICT", "Other Team bots are still using this computer");
    }
    await expireComputerExecutionLeases(deps.prisma, {
      computerId: computer.id,
      botId: bot.id,
    });
    if (computer.providerRef) {
      try {
        const ctx = computerContext(actor, bot.id, "stop");
        // Outlasts providers' own stall handling (an archiving stop force-stops itself after
        // ~90s): aborting earlier would strand the replacement boot behind a late stop.
        stopSignal = deadlineSignal(120_000, ctx.signal);
        const outcome = await withAbort(
          deps.sandbox.stop(
            toComputerRef(computer),
            { ...ctx, signal: stopSignal },
            {
              discardUnsaved: true,
            },
          ),
          stopSignal,
        );
        paused = outcome === "paused";
        stopConfirmed = true;
      } catch (error) {
        // The sandbox is already gone: nothing left to stop.
        if (!isSandboxGoneError(error)) throw error;
        gone = true;
        stopConfirmed = true;
      }
    }
    const stopped = await (gone
      ? deps.prisma.$transaction(async (tx) => {
          // Refusals preserve updatedAt, so lock before reading the recovery decision.
          await tx.$queryRaw`SELECT id FROM computers WHERE id = ${computer.id} FOR UPDATE`;
          const latest = await tx.computer.findUnique({ where: { id: computer.id } });
          return tx.computer.updateMany({
            where: ownClaim,
            data: {
              ...stoppedComputer({
                machine: needsOriginalDisk(latest ?? computer) ? "kept" : "gone",
                control: "release",
              }),
              updatedAt: claimStamp,
            },
          });
        })
      : deps.prisma.computer.updateMany({
          where: ownClaim,
          // Only a provider-confirmed loss clears the reference: a normal stop keeps the machine
          // (paused, or archived by the provider), and the boot below resumes it with its latest disk
          // instead of restoring the older saved home over files the stop just archived.
          data: {
            ...stoppedComputer({
              machine: "kept",
              control: "release",
            }),
            updatedAt: claimStamp,
          },
        }));
    if (stopped.count !== 1) {
      // Lost the claim to another owner while stopping: never overwrite it, report success, or boot.
      throw new ClientError("CONFLICT", "Computer is busy");
    }
    // recordComputerRunEnd catches its own write failures, so usage cleanup cannot strand the
    // replacement boot.
    await recordComputerRunEnd(deps.prisma, computer, gone || paused ? "gone" : "stopped");
  } catch (error) {
    // An aborted stop may still land provider-side after we stop waiting (some providers
    // ignore the signal), so the suspending claim stays: a new boot waits on it instead of
    // racing the late stop, and it goes stale for reclaim like any abandoned claim. Once the
    // stop landed, never put the old state back: the guest is no longer running.
    if (!stopConfirmed && !stopSignal?.aborted) {
      const restored = await bestEffort(
        "restore computer state after a refused restart stop",
        restoreClaim(),
      );
      if (previousState === "running" && restored?.count === 1) {
        scheduleComputerSleep(deps.jobs, computer.id, undefined, rateLimitEnds(error));
      }
    }
    throw error;
  }
  // Cleanup of the old lease must not strand a stopped computer: the replacement boot
  // proceeds even if recording cleanup or the job queue refuses.
  await bestEffort(
    "end teaching after computer restart",
    endTeachingWithLease(deps, actor.spaceId, controlLeaseId),
  );
  await bestEffort(
    "cancel computer control expiry after restart",
    deps.jobs.cancel(computerControlExpireJobKey(computer.id, controlLeaseId ?? undefined)),
  );
  try {
    return await bootNow();
  } catch (error) {
    if (!(error instanceof ComputerBusyError)) throw error;
    if (!(await sameBotRunWonBoot(deps, actor, bot.id, computer))) throw error;
    return computerStatus(deps, actor, bot.id);
  }
}
