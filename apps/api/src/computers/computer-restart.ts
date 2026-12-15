import { computerControlExpireJobKey } from "@rakazo/adapter-kit";
import {
  EXECUTION_LEASE_MS,
  endTeachingWithLease,
  isSandboxGoneError,
  toComputerRef,
} from "@rakazo/adapters";
import type { Actor, ComputerStatus } from "@rakazo/contracts";
import { ClientError, deadlineSignal, stoppedComputer, withAbort } from "@rakazo/core";
import {
  computerServesBot,
  expireComputerExecutionLeases,
  IsolationError,
  recordComputerRunEnd,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { RouterDeps } from "../router.js";
import { computerContext } from "../routes/shared.js";
import type { getComputerBot } from "./computer-control.js";
import {
  assertComputerRepairTarget,
  assertNotAnotherPersonsControl,
  computerStatus,
  otherActiveRunOnComputer,
} from "./computer-control.js";

/**
 * Force-restarts a bot's computer: stops it without saving, then boots it again from the last
 * saved home. Unlike Stop it claims from any state — a row wedged in "booting" is exactly what
 * it exists to recover — and it skips the checkpoint a guest that cannot answer would hang on.
 * The claim still fences on the state and machine first read, so a boot that finished in between
 * refuses instead of being knocked out from under its bot. A boot or suspend claim younger than
 * an execution lease is live and also refuses: only abandoned claims may be stolen.
 */
export async function restartComputer(
  deps: RouterDeps,
  actor: Actor,
  bot: Awaited<ReturnType<typeof getComputerBot>>,
  expectedComputerId: string | undefined,
  bootNow: () => Promise<ComputerStatus>,
): Promise<ComputerStatus> {
  if (!bot.computer) throw new IsolationError();
  assertComputerRepairTarget(bot.computer.id, expectedComputerId);
  assertNotAnotherPersonsControl(bot.computer, actor);
  if (bot.computer.state === "quarantined") {
    throw new ClientError(
      "CONFLICT",
      "Computer is quarantined; recover it instead of restarting it",
    );
  }
  const controlLeaseId = bot.computer.controlLeaseId;
  const now = new Date();
  const bootClaim = bot.computer.state === "booting" || bot.computer.state === "suspending";
  if (bootClaim && now.getTime() - bot.computer.updatedAt.getTime() < EXECUTION_LEASE_MS) {
    throw new ClientError("CONFLICT", "Computer is busy");
  }
  const claimed = await deps.prisma.computer.updateMany({
    where: {
      id: bot.computer.id,
      state: bot.computer.state,
      providerRef: bot.computer.providerRef,
      kind: bot.computer.kind,
      // An update, recovery or reset reserves the computer; forcing a restart over it would
      // stop the machine out from under that operation and boot into its reservation.
      maintenanceId: null,
      controlHolder: bot.computer.controlHolder,
      controlLeaseId,
      // The bot may have moved off this computer since the read above; never stop a machine
      // it no longer serves, even if the caller named it correctly at dialog-open time.
      AND: [computerServesBot(bot.id)],
      // Fence every claim on the read stamp: a restart or boot that completed meanwhile moved
      // it (even when it resumed the same machine and lease), and this stale request must
      // refuse instead of stopping that fresh session.
      updatedAt: bot.computer.updatedAt,
      executionLeases: {
        none: { botId: { not: bot.id }, expiresAt: { gt: now } },
      },
    },
    data: { state: "suspending" },
  });
  if (claimed.count !== 1) {
    throw new ClientError("CONFLICT", "Computer is busy");
  }
  const otherRun = await otherActiveRunOnComputer(deps.prisma, bot.computer.id, bot.id);
  if (otherRun) {
    await deps.prisma.computer.updateMany({
      where: { id: bot.computer.id, state: "suspending" },
      // Restore the claim stamp too, or the rollback re-arms the stale-claim wait it just used.
      data: { state: bot.computer.state, updatedAt: bot.computer.updatedAt },
    });
    throw new ClientError("CONFLICT", "Other Team bots are still using this computer");
  }
  // The whole teardown is one rollback unit: any failure before the boot restores the row it
  // claimed, so a failed restart never leaves an orphaned "suspending" claim blocking boots.
  let paused = false;
  let gone = false;
  let stopAborted = false;
  try {
    await expireComputerExecutionLeases(deps.prisma, {
      computerId: bot.computer.id,
      botId: bot.id,
    });
    if (bot.computer.providerRef) {
      try {
        const ctx = computerContext(actor, bot.id, "stop");
        // Outlasts providers' own stall handling (an archiving stop force-stops itself after
        // ~90s): aborting earlier would strand the replacement boot behind a late stop.
        const stopSignal = deadlineSignal(120_000, ctx.signal);
        stopSignal.addEventListener(
          "abort",
          () => {
            stopAborted = true;
          },
          { once: true },
        );
        const outcome = await withAbort(
          deps.sandbox.stop(
            toComputerRef(bot.computer),
            { ...ctx, signal: stopSignal },
            {
              discardUnsaved: true,
            },
          ),
          stopSignal,
        );
        paused = outcome === "paused";
      } catch (error) {
        // The sandbox is already gone: nothing left to stop.
        if (!isSandboxGoneError(error)) throw error;
        gone = true;
      }
    }
    const stopped = await deps.prisma.computer.updateMany({
      where: {
        id: bot.computer.id,
        state: "suspending",
        providerRef: bot.computer.providerRef,
        kind: bot.computer.kind,
        controlLeaseId,
      },
      // Only a provider-confirmed loss clears the reference: a normal stop keeps the machine
      // (paused, or archived by the provider), and the boot below resumes it with its latest disk
      // instead of restoring the older saved home over files the stop just archived.
      data:
        gone || !bot.computer.providerRef
          ? stoppedComputer({ machine: "gone", control: "release" })
          : stoppedComputer({ machine: "kept", control: "release" }),
    });
    if (stopped.count !== 1) return computerStatus(deps, actor, bot.id);
    await recordComputerRunEnd(deps.prisma, bot.computer, gone || paused ? "gone" : "stopped");
  } catch (error) {
    // An aborted stop may still land provider-side after we stop waiting (some providers
    // ignore the signal), so the suspending claim stays: a new boot waits on it instead of
    // racing the late stop, and it goes stale for reclaim like any abandoned claim.
    if (!stopAborted) {
      await bestEffort(
        "restore computer state after a refused restart stop",
        deps.prisma.computer.updateMany({
          where: { id: bot.computer.id, state: "suspending" },
          data: { state: bot.computer.state, updatedAt: bot.computer.updatedAt },
        }),
      );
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
    deps.jobs.cancel(computerControlExpireJobKey(bot.computer.id, controlLeaseId ?? undefined)),
  );
  return bootNow();
}
