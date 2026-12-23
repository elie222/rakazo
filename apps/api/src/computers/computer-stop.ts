import { ORPCError } from "@orpc/server";
import { computerControlExpireJobKey } from "@rakazo/adapter-kit";
import {
  checkpointAndStopComputer,
  endTeachingWithLease,
  isSandboxGoneError,
  rateLimitEnds,
  sandboxKindCapabilities,
  scheduleComputerSleep,
  signalComputerStop,
  sleepDeferReason,
  toComputerRef,
} from "@rakazo/adapters";
import type { Actor, ComputerStatus } from "@rakazo/contracts";
import { controlAfterPause, stoppedComputer } from "@rakazo/core";
import { expireComputerExecutionLeases, IsolationError, recordComputerRunEnd } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { RouterDeps } from "../router.js";
import { computerContext } from "../routes/shared.js";
import {
  assertNotAnotherPersonsControl,
  computerStatus,
  getComputerBot,
  legacyLocalMemoryClaim,
  lostMachine,
  otherActiveRunOnComputer,
} from "./computer-control.js";

export async function stopComputer(
  deps: RouterDeps,
  actor: Actor,
  botId: string,
): Promise<ComputerStatus> {
  const bot = await getComputerBot(deps, actor, botId);
  if (!bot.computer) throw new IsolationError();
  assertNotAnotherPersonsControl(bot.computer, actor);
  // A repeated Stop must not turn an unsafe guest back into an auto-startable one.
  if (bot.computer.state === "quarantined") {
    const { id, kind, state, providerRef, localMemoryGb, updatedAt } = bot.computer;
    if (providerRef) {
      await deps.sandbox.stop(toComputerRef(bot.computer), computerContext(actor, bot.id, "stop"));
      if (localMemoryGb != null && sandboxKindCapabilities(kind).localResources) {
        const released = await deps.prisma.computer.updateMany({
          where: { id, kind, state, providerRef, localMemoryGb, updatedAt },
          data: { localMemoryGb: null },
        });
        if (released.count === 1) await signalComputerStop(deps.events, bot.computer);
      }
    }
    return computerStatus(deps, actor, botId);
  }
  // Only a local start can find an orphan left before the VM reference was saved.
  if (
    bot.computer.state === "error" &&
    bot.computer.localMemoryGb != null &&
    (!bot.computer.providerRef || !sandboxKindCapabilities(bot.computer.kind).localResources)
  ) {
    throw new ORPCError("CONFLICT", {
      message: "Start the computer on its local host to finish cleaning up the previous VM.",
    });
  }
  const controlLeaseId = bot.computer.controlLeaseId;
  const now = new Date();
  const claimed = await deps.prisma.computer.updateMany({
    where: {
      id: bot.computer.id,
      // Provision may resume the sandbox after Stop returns; let the boot finish first. Stop
      // acts on the state it read, so one that changed since is busy too.
      state: { equals: bot.computer.state, notIn: ["booting", "suspending", "quarantined"] },
      providerRef: bot.computer.providerRef,
      kind: bot.computer.kind,
      localMemoryGb: bot.computer.localMemoryGb,
      maintenanceId: null,
      executionLeases: {
        none: { botId: { not: bot.id }, expiresAt: { gt: now } },
      },
    },
    data: { state: "suspending", ...legacyLocalMemoryClaim(deps, bot.computer) },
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
  let stopping = false;
  try {
    let paused = bot.computer.state === "stopped" || bot.computer.state === "suspended";
    let gone = false;
    if (bot.computer.providerRef) {
      const ctx = computerContext(actor, bot.id, "stop");
      const ref = toComputerRef(bot.computer);
      try {
        if (paused) {
          // It was saved when it went down or its provider kept the disk, so a save would only
          // wake it.
          stopping = true;
          await deps.sandbox.stop(ref, ctx, { keepUnsaved: true });
        } else {
          paused =
            (await checkpointAndStopComputer(deps, bot.computer, ref, ctx, () => {
              stopping = true;
            })) === "gone";
        }
      } catch (error) {
        // The sandbox is already gone: nothing left to checkpoint or stop.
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
      },
      data:
        paused && !gone && bot.computer.providerRef
          ? {
              ...stoppedComputer({ machine: "kept", control: "keep" }),
              ...controlAfterPause(controlLeaseId),
            }
          : stoppedComputer({
              machine: gone ? await lostMachine(deps.prisma, bot.computer) : "kept",
              control: "release",
            }),
    });
    if (stopped.count !== 1) return computerStatus(deps, actor, botId);
    await recordComputerRunEnd(deps.prisma, bot.computer, gone || paused ? "gone" : "stopped");
    await endTeachingWithLease(deps, actor.spaceId, controlLeaseId);
    await signalComputerStop(deps.events, bot.computer);
  } catch (error) {
    // A failed save, or a stop the provider put off, leaves the computer up: hand it back
    // to idle sleep and metering instead of hiding it as an error.
    const stillUp = !stopping || sleepDeferReason(error) !== undefined;
    await bestEffort(
      "restore the computer state after a failed stop",
      deps.prisma.computer.updateMany({
        where: { id: bot.computer.id, state: "suspending" },
        data: { state: stillUp ? bot.computer.state : "error" },
      }),
    );
    if (stillUp) scheduleComputerSleep(deps.jobs, bot.computer.id, undefined, rateLimitEnds(error));
    throw error;
  }
  await deps.jobs.cancel(computerControlExpireJobKey(bot.computer.id, controlLeaseId ?? undefined));
  return computerStatus(deps, actor, botId);
}
