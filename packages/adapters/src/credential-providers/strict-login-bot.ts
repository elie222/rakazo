import type {
  AdapterContext,
  AgentHomeStore,
  JobPublisher,
  SandboxProvider,
  SecretStore,
} from "@rakazo/adapter-kit";
import { ClientError, WAITING_ON_USER_RUN_STATUSES, WORKING_RUN_STATUSES } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  cancelRunsInTransaction,
  commitBotUpdate,
  expireComputerExecutionLeases,
  hasActiveComputerControl,
  recordComputerRunEnd,
  spaceIsShared,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { scheduleComputerSleep } from "../computers/computer-idle.js";
import { provisionComputer } from "../computers/computer-lifecycle.js";
import { isSandboxGoneError } from "../computers/sandbox/sandbox-errors.js";
import { toComputerRef } from "../computers/screens/computer-support.js";
import { removeAgentHome } from "../storage/home.js";
import {
  deleteProviderRows,
  saveAttestation,
  strictLoginBotKind,
} from "./credential-provider-store.js";
import { CODE_CAPABLE_TOOLS, strictLoginBotComputer, toolsHash } from "./external-login-use.js";

/** Why a bot can't be made a strict login bot now; the message is for the person. */
export class StrictLoginBotError extends ClientError {
  constructor(message: string) {
    super("BAD_REQUEST", message);
    this.name = "StrictLoginBotError";
  }
}

export type StrictLoginBotDeps = {
  prisma: PrismaClient;
  secretStore: SecretStore;
  sandbox: SandboxProvider;
  home: AgentHomeStore;
  jobs: JobPublisher;
  events: ThreadEvents;
  dataDir?: string;
};

/**
 * Makes a bot a strict login bot in one action: turns off every code-capable tool in its settings,
 * deletes its Private computer's home while the computer is down (a new computer would reuse the
 * same home), starts it from that empty home, and records which computer, home and start it was.
 * A fill checks all of it again, so any later change ends the attestation until this runs again.
 */
export async function makeStrictLoginBot(
  deps: StrictLoginBotDeps,
  actor: { userId: string; spaceId: string },
  botId: string,
  context: AdapterContext,
): Promise<{ at: string }> {
  const at = new Date();
  const scope = { userId: actor.userId, spaceId: actor.spaceId };
  const bot = await deps.prisma.bot.findFirst({
    where: { id: botId, spaceId: actor.spaceId, userId: actor.userId, archivedAt: null },
    include: { computer: true, thread: { select: { id: true } } },
  });
  if (!bot) throw new StrictLoginBotError("Only the bot's owner can make it a login bot.");
  const computer = bot.computer;
  if (computer?.scope !== "dedicated")
    throw new StrictLoginBotError("Give this bot its own Private computer first.");
  if (!strictLoginBotComputer(computer.kind))
    throw new StrictLoginBotError(
      "Login bots work only on computers this server runs itself, for now.",
    );
  if (await spaceIsShared(deps.prisma, actor.spaceId))
    throw new StrictLoginBotError("Login bots work only in a Space you don't share.");
  // The same claim as switching computers, so neither runs while the other does. A switch that
  // finished since the bot was read left it on another computer, so the claim fails.
  const claimed = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM computers WHERE id = ${computer.id} FOR UPDATE`;
    return tx.bot.updateMany({
      where: {
        id: bot.id,
        computerId: computer.id,
        computerSwitching: false,
        computer: { maintenanceId: null },
      },
      data: { computerSwitching: true },
    });
  });
  if (claimed.count !== 1) throw new StrictLoginBotError("The computer is busy. Try again.");
  try {
    // A working run could use the computer while its home is deleted, or run code with the tools
    // it was offered before they were turned off, so it is stopped first. A run waiting on its
    // person does neither until it is answered, so this ends it below, as Stop would. A new bot's
    // intro question may keep waiting: it is offered only ask_user and update_bot (see
    // selectBuiltinToolsForRun), and its answer starts it over as a user run that reads the
    // bot's settings then.
    const working = await deps.prisma.run.findFirst({
      where: {
        botId: bot.id,
        status: { in: [...WORKING_RUN_STATUSES] },
        trigger: { not: "created" },
      },
      select: { thread: { select: { botId: true, group: { select: { name: true } } } } },
    });
    if (working) throw new StrictLoginBotError(workingRunRefusal(working.thread));
    if (hasActiveComputerControl(computer))
      throw new StrictLoginBotError("Release the computer first.");
    // An earlier attestation ends now, so a failure below leaves the bot not strict. The checks
    // above change nothing, so a bot they refuse stays as it was.
    await endWaitingRuns(deps, actor.spaceId, bot.id);
    await deleteProviderRows(deps, actor.userId, [strictLoginBotKind(bot.id)]);
    const disabledBuiltinTools = [
      ...new Set([...bot.disabledBuiltinTools, ...CODE_CAPABLE_TOOLS]),
    ].sort();
    if (bot.thread) {
      await commitBotUpdate({
        prisma: deps.prisma,
        notify: (threadId, seq) => deps.events.notify(threadId, seq),
        spaceId: actor.spaceId,
        threadId: bot.thread.id,
        botId: bot.id,
        data: { disabledBuiltinTools },
        emitBotUpdated: true,
      });
    } else {
      await deps.prisma.bot.update({ where: { id: bot.id }, data: { disabledBuiltinTools } });
    }
    // Down first: nothing may run in the home while it is deleted, and no process survives it.
    if (computer.providerRef) {
      const ref = toComputerRef(computer);
      await bestEffort("release screen", deps.sandbox.releaseScreen?.(ref, context));
      try {
        await deps.sandbox.destroy(ref, context);
      } catch (error) {
        if (!isSandboxGoneError(error)) throw error;
      }
    }
    await expireComputerExecutionLeases(deps.prisma, { computerId: computer.id });
    await deps.prisma.computer.update({
      where: { id: computer.id },
      data: {
        state: "stopped",
        providerRef: null,
        restorePending: false,
        controlHolder: "none",
        controlLeaseId: null,
        controlUserId: null,
        controlLeaseExpiresAt: null,
        controlBotId: null,
        // The stored home is forgotten, so the next start restores nothing.
        homeStorageId: null,
        homeStorageKey: null,
        homeStorageRevision: null,
        homeRevision: "empty",
        homeRevisionAt: null,
      },
    });
    if (computer.providerRef) await recordComputerRunEnd(deps.prisma, computer, "replaced");
    await removeAgentHome(deps.home, computer.homeKey, deps.dataDir ?? "./data");
    const emptiedAt = new Date();
    try {
      await provisionComputer(deps, computer.id, context);
    } catch (error) {
      // Nothing is attested: the earlier record is gone and none is written.
      getLogger().warn("strict_login_bot.start_failed", {
        botId: bot.id,
        errorName: error instanceof Error ? error.name : typeof error,
      });
      throw new StrictLoginBotError(
        "Your bot's computer could not start. Its files were cleared and its tools turned off; try again.",
      );
    }
    scheduleComputerSleep(deps.jobs, computer.id);
    const started = await deps.prisma.computer.findUniqueOrThrow({
      where: { id: computer.id },
      select: { homeRevision: true, runningSince: true },
    });
    await saveAttestation(deps, scope, {
      botId: bot.id,
      computerId: computer.id,
      homeRevision: started.homeRevision,
      runningSince: started.runningSince?.toISOString() ?? null,
      at: at.toISOString(),
      emptiedAt: emptiedAt.toISOString(),
      toolsHash: toolsHash(disabledBuiltinTools),
    });
    getLogger().info("strict_login_bot.attested", { botId: bot.id, computerId: computer.id });
    return { at: at.toISOString() };
  } finally {
    await bestEffort(
      "end login bot switch",
      deps.prisma.bot.updateMany({ where: { id: bot.id }, data: { computerSwitching: false } }),
    );
  }
}

/** Where the bot works, so its person knows which chat to stop it in. */
function workingRunRefusal(
  thread: { botId: string | null; group: { name: string } | null } | null,
) {
  const where = thread?.group
    ? `in the group chat “${thread.group.name}”`
    : thread?.botId
      ? "in its chat"
      : "on a task of its own";
  return `The bot is still working ${where}. Stop it from that chat's menu, then try again. Anything it is only waiting on you for ends on its own when you make it a login bot.`;
}

/** Ends the bot's runs that wait on its person, as Stop would, so none resumes with old tools. */
async function endWaitingRuns(deps: StrictLoginBotDeps, spaceId: string, botId: string) {
  const ended = await deps.prisma.$transaction(async (tx) => {
    const waiting = await tx.run.findMany({
      where: {
        botId,
        spaceId,
        status: { in: [...WAITING_ON_USER_RUN_STATUSES] },
        trigger: { not: "created" },
      },
      select: { id: true, taskId: true, userId: true, spaceId: true, threadId: true },
    });
    const threadIds = [...new Set(waiting.flatMap((run) => (run.threadId ? [run.threadId] : [])))];
    // Thread rows first, in one order, as Stop and an answer take them.
    for (const threadId of threadIds.sort())
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR UPDATE`;
    const cancelled = await cancelRunsInTransaction(tx, waiting, new Date());
    const events: Array<{ threadId: string; seq: number }> = [];
    for (const run of cancelled) {
      if (!run.threadId) continue;
      const event = await appendEventInTransaction(tx, {
        spaceId,
        threadId: run.threadId,
        botId,
        type: "run.cancelled",
        runId: run.id,
        payload: {},
      });
      events.push({ threadId: run.threadId, seq: event.seq });
    }
    return events;
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  for (const { threadId, seq } of ended) await deps.events.notify(threadId, seq);
  if (ended.length) await deps.events.publishSpaceChange?.(spaceId, "runs");
}
