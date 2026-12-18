import type { AgentHomeStore, SandboxProvider } from "@rakazo/adapter-kit";
import { createAdapterContext } from "@rakazo/adapter-kit";
import type { Actor, Bot, ComputerMode } from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  ClientError,
  computerUsingRuns,
  controlAfterPause,
  stoppedComputer,
} from "@rakazo/core";
import type { createRepos, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  assertCanChangeBot,
  assertCanChangeLockedBot,
  botAccessOf,
  expireComputerExecutionLeases,
  hasActiveComputerControl,
  holdsLocalComputerMemory,
  IsolationError,
  isRecordNotFound,
  recordComputerRunEnd,
} from "@rakazo/db";
import { toComputerRef } from "./computer-lifecycle.js";
import { signalComputerStop } from "./computer-status-events.js";
import { checkpointAndStopComputer } from "./computer-workspace.js";
import { sandboxKindCapabilities } from "./sandbox/sandbox-kind-capabilities.js";
import { endTeachingWithLease } from "./screens/computer-control.js";

export type BotComputerSwitchDeps = {
  prisma: PrismaClient;
  home: AgentHomeStore;
  sandbox: SandboxProvider;
  events: Pick<ThreadEvents, "draftRecordingsOfLease" | "publishSpaceChange">;
  repos: Pick<ReturnType<typeof createRepos>, "getBot" | "setBotComputer">;
};

/**
 * Moves a bot between the Space's team computer and its own. Leaving its own computer saves and
 * stops it first, so nothing it was doing is lost; a bot that is working or being driven by a
 * person is refused instead.
 */
export async function switchBotComputer(
  deps: BotComputerSwitchDeps,
  actor: Actor,
  botId: string,
  mode: ComputerMode,
): Promise<{ bot: Bot; switched: boolean }> {
  const bot = await deps.repos.getBot(actor, botId);
  await assertCanChangeBot(deps.prisma, actor, bot);
  if (!bot.computer) throw new IsolationError();
  if (mode === "team" && botAccessOf(bot) === "selected") {
    throw new ClientError("CONFLICT", "Bots with restricted access cannot use the Team Computer.");
  }
  const currentMode = bot.computer.scope === "dedicated" ? "dedicated" : "team";
  if (currentMode === mode) {
    return { bot: await deps.repos.setBotComputer(actor, bot.id, mode), switched: false };
  }
  const claimed = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM computers WHERE id = ${bot.computerId} FOR UPDATE`;
    const locked = await assertCanChangeLockedBot(tx, actor, bot.id);
    if (mode === "team" && botAccessOf(locked) === "selected") {
      throw new ClientError(
        "CONFLICT",
        "Bots with restricted access cannot use the Team Computer.",
      );
    }
    return tx.bot.updateMany({
      where: { id: bot.id, computerSwitching: false, computer: { maintenanceId: null } },
      data: { computerSwitching: true },
    });
  });
  if (claimed.count !== 1)
    throw new ClientError("CONFLICT", "The computer is busy; try again in a moment.");
  try {
    const active = await deps.prisma.run.findFirst({
      where: { botId: bot.id, status: { in: [...ACTIVE_RUN_STATUSES] }, ...computerUsingRuns() },
      select: { id: true },
    });
    if (active) throw new ClientError("BAD_REQUEST", "Stop the bot first");
    if (bot.computer.controlBotId === bot.id && hasActiveComputerControl(bot.computer)) {
      throw new ClientError("BAD_REQUEST", "Release the computer first");
    }
    // A failed local cleanup keeps its memory reservation until the provider confirms removal.
    // Leaving its row untouched avoids releasing that claim on a mode switch.
    const unresolvedLocalReservation =
      bot.computer.state !== "running" &&
      holdsLocalComputerMemory(
        bot.computer,
        sandboxKindCapabilities(bot.computer.kind).localResources === true,
      );
    if (
      bot.computer.scope === "dedicated" &&
      bot.computer.providerRef &&
      !unresolvedLocalReservation
    ) {
      const context = createAdapterContext(actor, bot.id, "computer.switch");
      const ref = toComputerRef(bot.computer);
      const reason =
        bot.computer.state === "running"
          ? await checkpointAndStopComputer(deps, bot.computer, ref, context)
          : null;
      await expireComputerExecutionLeases(deps.prisma, {
        computerId: bot.computer.id,
        botId: bot.id,
      });
      const { id, state, kind, providerRef } = bot.computer;
      // A start can win while this switch waits. Marking its new machine stopped would orphan it.
      const stopped = await deps.prisma.computer.updateMany({
        where: { id, state, kind, providerRef },
        data:
          reason === "stopped"
            ? stoppedComputer({ machine: "kept", control: "release" })
            : {
                ...stoppedComputer({ machine: "kept", control: "keep" }),
                ...controlAfterPause(bot.computer.controlLeaseId),
              },
      });
      if (stopped.count !== 1) {
        await deps.prisma.computer.findUniqueOrThrow({ where: { id }, select: { id: true } });
        throw new ClientError("CONFLICT", "The computer is busy; try again in a moment.");
      }
      if (reason) await recordComputerRunEnd(deps.prisma, bot.computer, reason);
      await endTeachingWithLease(deps, actor.spaceId, bot.computer.controlLeaseId);
      if (reason) await signalComputerStop(deps.events, bot.computer);
    }
    return { bot: await deps.repos.setBotComputer(actor, bot.id, mode), switched: true };
  } catch (error) {
    // Removing the bot mid-switch also deletes its dedicated computer.
    if (isRecordNotFound(error)) throw new ClientError("NOT_FOUND", "Not Found");
    throw error;
  } finally {
    await deps.prisma.bot.updateMany({
      where: { id: bot.id },
      data: { computerSwitching: false },
    });
  }
}
