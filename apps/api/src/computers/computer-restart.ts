import { ORPCError } from "@orpc/server";
import { computerControlExpireJobKey } from "@rakazo/adapter-kit";
import { endTeachingWithLease, isSandboxGoneError, toComputerRef } from "@rakazo/adapters";
import type { Actor, ComputerStatus } from "@rakazo/contracts";
import { stoppedComputer } from "@rakazo/core";
import { expireComputerExecutionLeases, IsolationError, recordComputerRunEnd } from "@rakazo/db";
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
 * refuses instead of being knocked out from under its bot.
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
  const controlLeaseId = bot.computer.controlLeaseId;
  const now = new Date();
  const claimed = await deps.prisma.computer.updateMany({
    where: {
      id: bot.computer.id,
      state: bot.computer.state,
      providerRef: bot.computer.providerRef,
      kind: bot.computer.kind,
      maintenanceId: bot.computer.maintenanceId ?? null,
      executionLeases: {
        none: { botId: { not: bot.id }, expiresAt: { gt: now } },
      },
    },
    data: { state: "suspending" },
  });
  if (claimed.count !== 1) {
    throw new ORPCError("CONFLICT", {
      message: "Computer is busy",
    });
  }
  const otherRun = await otherActiveRunOnComputer(deps.prisma, bot.computer.id, bot.id);
  if (otherRun) {
    await deps.prisma.computer.updateMany({
      where: { id: bot.computer.id, state: "suspending" },
      data: { state: bot.computer.state },
    });
    throw new ORPCError("CONFLICT", {
      message: "Other Team bots are still using this computer",
    });
  }
  await expireComputerExecutionLeases(deps.prisma, {
    computerId: bot.computer.id,
    botId: bot.id,
  });
  // No checkpoint: a guest that cannot answer cannot save, and discarding its unsaved
  // work is what forcing means. The last saved home is what the fresh boot restores.
  try {
    if (bot.computer.providerRef) {
      try {
        await deps.sandbox.stop(
          toComputerRef(bot.computer),
          computerContext(actor, bot.id, "stop"),
        );
      } catch (error) {
        // The sandbox is already gone: nothing left to stop.
        if (!isSandboxGoneError(error)) throw error;
      }
    }
  } catch (error) {
    await bestEffort(
      "restore computer state after a refused restart stop",
      deps.prisma.computer.updateMany({
        where: { id: bot.computer.id, state: "suspending" },
        data: { state: bot.computer.state },
      }),
    );
    throw error;
  }
  const stopped = await deps.prisma.computer.updateMany({
    where: {
      id: bot.computer.id,
      state: "suspending",
      providerRef: bot.computer.providerRef,
      kind: bot.computer.kind,
    },
    data: stoppedComputer({ machine: "gone", control: "release" }),
  });
  if (stopped.count !== 1) return computerStatus(deps, actor, bot.id);
  await recordComputerRunEnd(deps.prisma, bot.computer, "gone");
  await endTeachingWithLease(deps, actor.spaceId, controlLeaseId);
  await deps.jobs.cancel(computerControlExpireJobKey(bot.computer.id, controlLeaseId ?? undefined));
  return bootNow();
}
