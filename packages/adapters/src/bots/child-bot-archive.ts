import type { AdapterContext } from "@rakazo/adapter-kit";
import { isSandboxProviderOutage, routineJobKey, runJobKey } from "@rakazo/adapter-kit";
import { ACTIVE_RUN_STATUSES } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import {
  botVisibleWhere,
  cancelRunsInTransaction,
  computerScopeKey,
  draftRecordingsOfLeaseInTransaction,
  expireComputerExecutionLeases,
  recordComputerRunEnd,
  sameAudience,
  sameAudienceWhere,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { checkpointAndStopComputer } from "../computers/computer-workspace.js";
import { isSandboxGoneError } from "../computers/sandbox/sandbox-errors.js";
import { BrowserStoppedReleaseError } from "../computers/screens/computer-screens.js";
import { toComputerRef } from "../computers/screens/computer-support.js";
import { chatSpeakers } from "../messaging/chat-speakers.js";
import type { BotLifecycleDeps, LifecycleBot } from "./child-bots.js";

const ARCHIVE_AUDIENCE_REFUSAL =
  "That bot isn't shared with the same people as this chat, so you can't archive it.";

class ArchiveAudienceRefusal extends Error {}

export function confirmSpawnedBotName(confirmName: string, botName: string) {
  if (confirmName !== botName) {
    return {
      ok: false as const,
      error: "confirm_name must exactly match the bot's name. Refusing to archive.",
    };
  }
  return { ok: true as const };
}

/** Management stays within the current space, whichever member created the bot. */
export function managedBotsWhere(caller: {
  spaceId: string;
  userId?: string;
}): Prisma.BotWhereInput {
  return {
    spaceId: caller.spaceId,
    ...(caller.userId ? botVisibleWhere(caller.userId) : {}),
  };
}

/**
 * Creation provenance for the roster metadata, whichever member's run spawned the bot; this
 * does not grant management permissions.
 */
export function createdByWhere(caller: { botId: string; spaceId: string }): Prisma.BotWhereInput {
  return { parentBotId: caller.botId, spaceId: caller.spaceId };
}

export async function archiveSpawnedBot(
  deps: BotLifecycleDeps,
  input: {
    spawnedByBotId: string;
    /** The run asking, which finishes its reply even when it archives its own bot. */
    runId: string;
    userId: string;
    spaceId: string;
    /** The chat the caller is in; every bot speaking there bounds what it may archive. */
    threadId?: string;
    confirmName: string;
    botId?: string;
  },
  context: AdapterContext,
) {
  const confirmName = input.confirmName.trim();
  if (!confirmName) {
    return { error: "confirm_name is required. Refusing to archive." };
  }

  // Archived bots stay eligible so retries can reconcile unfinished cleanup.
  const speakers = input.threadId
    ? await chatSpeakers(deps.prisma, input.spawnedByBotId, input.threadId)
    : [input.spawnedByBotId];
  const matches = await deps.prisma.bot.findMany({
    where: {
      ...managedBotsWhere(input),
      // Archiving stops the bot's work and names it in this chat, so the target must be shared
      // with exactly the people who can read every word in it, not merely visible to its owner.
      AND: await Promise.all(speakers.map((id) => sameAudienceWhere(deps.prisma, id))),
      ...(input.botId ? { id: input.botId } : { name: confirmName }),
    },
    take: 2,
  });

  if (input.botId && matches.length === 0) {
    return { error: "That bot is not in this space. Refusing to archive." };
  }
  if (!input.botId && matches.length === 0) {
    return { error: `This space has no bot named "${confirmName}". Refusing to archive.` };
  }
  if (!input.botId && matches.length > 1) {
    return {
      error: `More than one bot is named "${confirmName}". Pass bot_id as well as confirm_name.`,
    };
  }

  const target = matches[0]!;
  const confirmed = confirmSpawnedBotName(confirmName, target.name);
  if (!confirmed.ok) return confirmed;
  const self = target.id === input.spawnedByBotId;
  try {
    await archiveBot(deps, target, context, {
      ...(self ? { keepRunId: input.runId } : {}),
      speakers,
    });
  } catch (error) {
    if (error instanceof ArchiveAudienceRefusal) return { error: error.message };
    throw error;
  }
  return { ok: true as const, botId: target.id, name: target.name };
}

export async function archiveBot(
  deps: BotLifecycleDeps,
  bot: LifecycleBot,
  context: AdapterContext,
  options?: { keepRunId?: string; speakers?: string[] },
) {
  const [dedicated, activeRuns, activeRoutines] = await Promise.all([
    deps.prisma.computer.findUnique({
      where: {
        scopeKey: computerScopeKey({
          mode: "dedicated",
          spaceId: bot.spaceId,
          userId: bot.userId,
          botId: bot.id,
        }),
      },
    }),
    deps.prisma.run.findMany({
      where: {
        botId: bot.id,
        status: { in: [...ACTIVE_RUN_STATUSES] },
        ...(options?.keepRunId ? { id: { not: options.keepRunId } } : {}),
      },
      select: { id: true, taskId: true, userId: true, spaceId: true },
    }),
    deps.prisma.routine.findMany({
      where: { botId: bot.id, active: true },
      select: { id: true },
    }),
  ]);
  const now = new Date();
  const cancelledRuns = await deps.prisma.$transaction(async (tx) => {
    if (options?.speakers?.length) {
      // Hold the target and every speaker before rechecking, so a sharing change cannot commit
      // between the caller's lookup and the archive.
      const held = [...new Set([...options.speakers, bot.id])].sort();
      for (const botId of held)
        await tx.$queryRaw`SELECT id FROM bots WHERE id = ${botId} FOR NO KEY UPDATE`;
      if (!(await sameAudience(tx, options.speakers, bot.id)))
        throw new ArchiveAudienceRefusal(ARCHIVE_AUDIENCE_REFUSAL);
    }
    const cancelled = await cancelRunsInTransaction(tx, activeRuns, now);
    // The routines that were on are marked, so restoring the bot turns the same ones back on.
    await tx.routine.updateMany({
      where: { botId: bot.id, active: true },
      data: { resumeOnRestore: true },
    });
    await tx.routine.updateMany({
      where: { botId: bot.id },
      data: { active: false, nextRunAt: null },
    });
    // The asking run keeps its computer lease until it ends, so its heartbeat does not abort it.
    await expireComputerExecutionLeases(tx, {
      botId: bot.id,
      ...(options?.keepRunId ? { runId: { not: options.keepRunId } } : {}),
    });
    // Archiving ends a person's control of the bot's screen, and the recording made under it.
    const held = await tx.computer.findMany({
      where: { controlBotId: bot.id, controlLeaseId: { not: null } },
      select: { spaceId: true, controlLeaseId: true },
    });
    await tx.computer.updateMany({
      where: { controlBotId: bot.id },
      data: releasedComputerLease(),
    });
    for (const { spaceId, controlLeaseId } of held) {
      await draftRecordingsOfLeaseInTransaction(tx, { spaceId, leaseId: controlLeaseId! });
    }
    if (dedicated) {
      await tx.computer.updateMany({
        where: { id: dedicated.id, state: { notIn: ["running", "quarantined"] } },
        data: { state: "stopped" },
      });
    }
    await tx.bot.update({
      where: { id: bot.id },
      data: { archivedAt: bot.archivedAt ?? now, pinned: false },
    });
    return cancelled;
  });
  // Activity leaves out archived bots' runs, and their routines are paused.
  await deps.events?.publishSpaceChange?.(bot.spaceId, "runs");
  await deps.events?.publishSpaceChange?.(bot.spaceId, "routines");
  await Promise.allSettled([
    ...cancelledRuns.map((run) => deps.jobs.cancel(runJobKey(run.id))),
    ...activeRoutines.map((routine) => deps.jobs.cancel(routineJobKey(routine.id))),
  ]);
  await releaseTeamComputerScreen(deps, bot, dedicated?.id, context);
  const currentDedicated = dedicated
    ? await deps.prisma.computer.findUnique({ where: { id: dedicated.id } })
    : null;
  if (currentDedicated?.providerRef && currentDedicated.state === "running") {
    const ref = toComputerRef(currentDedicated);
    await checkpointAndStopComputer(deps, currentDedicated, ref, context);
    await deps.prisma.computer.updateMany({
      where: {
        id: currentDedicated.id,
        state: "running",
        providerRef: currentDedicated.providerRef,
      },
      data: { state: "stopped" },
    });
    await recordComputerRunEnd(deps.prisma, currentDedicated, "stopped");
  }
}

export function releasedComputerLease() {
  return {
    controlHolder: "none" as const,
    controlLeaseId: null,
    controlUserId: null,
    controlLeaseExpiresAt: null,
    controlBotId: null,
  };
}

export async function releaseTeamComputerScreen(
  deps: BotLifecycleDeps,
  bot: LifecycleBot,
  dedicatedId: string | undefined,
  context: AdapterContext,
  options?: { cancelRunWork?: boolean },
) {
  const computer = await sharedTeamComputer(deps, bot, dedicatedId);
  if (!computer?.providerRef) return computer;
  // archive_bot runs inside the parent bot, and hard delete can omit botId.
  // Release this bot's screen; the caller's lease must not veto or redirect it.
  // Profile removal waits on the browser stop. A timed-out or failed stop can
  // return while Chromium is still exiting, and that process would recreate
  // the profile. A stop that succeeds and then fails while reacquiring the
  // screen lock or clearing the slot still removes the profile.
  try {
    await deps.sandbox.releaseScreen?.(toComputerRef(computer), {
      ...context,
      botId: bot.id,
      screenLeaseId: undefined,
      ...(options?.cancelRunWork ? { cancelRunWork: true } : {}),
    });
  } catch (error) {
    // No browser runs on a sandbox that is gone, so only its stored profile is left to remove.
    if (isSandboxGoneError(error)) return { ...computer, providerRef: null };
    if (isSandboxProviderOutage(error)) getLogger().warn("team screen release", { error });
    else getLogger().error("team screen release", error);
    if (error instanceof BrowserStoppedReleaseError) return computer;
    return null;
  }
  return computer;
}

async function sharedTeamComputer(
  deps: BotLifecycleDeps,
  bot: LifecycleBot,
  dedicatedId: string | undefined,
) {
  if (!bot.computerId || bot.computerId === dedicatedId) return null;
  const computer = await deps.prisma.computer.findUnique({ where: { id: bot.computerId } });
  if (computer?.scope !== "team") return null;
  return computer;
}
