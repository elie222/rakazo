import {
  BACKGROUND_HELPER_TRIGGER,
  WAITING_ON_USER_RUN_STATUSES,
  WORKING_RUN_STATUSES,
} from "@rakazo/core";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  cancelRunsInTransaction,
  expireComputerExecutionLeases,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";

/**
 * Runs a bot setting can't change under: work in progress, and a helper waiting on its person,
 * which only Stop ends, returning its outcome to the chat that started it. A new bot's intro
 * question is not one: it is offered only ask_user and update_bot (see selectBuiltinToolsForRun),
 * and its answer starts it over as a user run that reads the bot's settings then.
 */
export function botWorkInProgress(botId: string): Prisma.RunWhereInput {
  return {
    botId,
    trigger: { not: "created" },
    OR: [
      { status: { in: [...WORKING_RUN_STATUSES] } },
      { status: { in: [...WAITING_ON_USER_RUN_STATUSES] }, trigger: BACKGROUND_HELPER_TRIGGER },
    ],
  };
}

/** Where the bot works, so its person knows which chat to stop it in. */
export const workInProgressThread = {
  thread: { select: { botId: true, group: { select: { name: true } } } },
} satisfies Prisma.RunSelect;

/**
 * The refusal for work in progress, naming the chat to stop it in. `when` ends "Anything it is
 * only waiting on you for ends on its own when you ...".
 */
export function workingRunRefusal(
  thread: { botId: string | null; group: { name: string } | null } | null,
  when: string,
) {
  const working = thread?.group
    ? `in the group chat “${thread.group.name}”. Stop it in that chat`
    : thread?.botId
      ? "in its chat. Stop it in that chat"
      : "on a task of its own. Stop it";
  return `The bot is still working ${working}, then try again. Anything it is only waiting on you for ends on its own when you ${when}.`;
}

/**
 * Ends the bot's runs that wait on its person, as Stop would. Not the intro question, nor a helper
 * (see botWorkInProgress).
 */
export async function endWaitingRuns(
  deps: { prisma: PrismaClient; events: Pick<ThreadEvents, "notify" | "publishSpaceChange"> },
  spaceId: string,
  botId: string,
) {
  const ended = await deps.prisma.$transaction(async (tx) => {
    const waiting = await tx.run.findMany({
      where: {
        botId,
        spaceId,
        status: { in: [...WAITING_ON_USER_RUN_STATUSES] },
        trigger: { notIn: ["created", BACKGROUND_HELPER_TRIGGER] },
      },
      select: { id: true, taskId: true, userId: true, spaceId: true, threadId: true },
    });
    const threadIds = [...new Set(waiting.flatMap((run) => (run.threadId ? [run.threadId] : [])))];
    // Thread rows first, in one order, as Stop and an answer take them.
    for (const threadId of threadIds.sort())
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR UPDATE`;
    const cancelled = await cancelRunsInTransaction(tx, waiting, new Date());
    const ids = cancelled.map((run) => run.id);
    if (ids.length) {
      // As Stop does: messages it was to take go with it, and so does a computer kept for a card.
      await tx.steeringMessage.deleteMany({ where: { runId: { in: ids } } });
      await expireComputerExecutionLeases(tx, { runId: { in: ids } });
    }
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
