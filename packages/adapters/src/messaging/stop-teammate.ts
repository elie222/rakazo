import type { SandboxProvider } from "@rakazo/adapter-kit";
import { resolveBotAddress, WORKING_RUN_STATUSES } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  cancelRunsInTransaction,
  storedMessageBlocks,
  THREAD_LOCK_TRANSACTION_OPTIONS,
  transientRunEventsWhere,
} from "@rakazo/db";
import { finishThreadStop } from "../runs/lifecycle/thread-stop.js";
import { botMessageRoute, unresolvedBotError } from "./bot-messages.js";

const stopTeammateRunSelect = {
  id: true,
  taskId: true,
  botId: true,
  userId: true,
  spaceId: true,
  threadId: true,
  trigger: true,
  sourceMessageId: true,
  routineId: true,
  routine: { select: { name: true } },
  sourceMessage: { select: { blocks: true } },
} as const;

/**
 * Stops active `bot_message` runs that `sender` itself sent to a named teammate.
 * Runs started by a person, a routine, or another bot are never touched, and runs
 * waiting on the user (input or takeover) are left alone. Sends no message and
 * starts no turn on the teammate.
 */
export async function stopTeammateJob(
  deps: {
    prisma: PrismaClient;
    sandbox: SandboxProvider;
    events: Pick<ThreadEvents, "notify" | "publishSpaceChange">;
  },
  run: {
    spaceId: string;
    threadId: string;
    userId: string;
    sourceMessageId?: string | null;
  },
  sender: { id: string; name: string },
  input: { bot_id?: string; confirm_name?: string },
) {
  const candidates = await deps.prisma.bot.findMany({
    where: { spaceId: run.spaceId, archivedAt: null },
    select: {
      id: true,
      name: true,
      conversationMode: true,
      access: true,
      thread: { select: { id: true } },
    },
  });
  const senderRow = candidates.find((bot) => bot.id === sender.id);
  if (senderRow?.access === "selected") {
    return {
      ok: false as const,
      error: "bots with restricted access cannot stop jobs on other bots",
    };
  }
  const reachable = candidates.filter((bot) => bot.access !== "selected");
  const target = resolveBotAddress(reachable, {
    botId: input.bot_id,
    name: input.confirm_name,
  });
  if (!target) {
    return { ok: false as const, error: unresolvedBotError(reachable, sender.id) };
  }
  if (target.id === sender.id) {
    return { ok: false as const, error: "a bot cannot stop its own chat with stop_teammate" };
  }
  const route = await botMessageRoute(deps.prisma, run, target);
  if ("error" in route) return { ok: false as const, error: route.error };

  const targetThreadId = route.threadId;
  const stop = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${targetThreadId} FOR UPDATE`;
    const candidatesToStop = await tx.run.findMany({
      where: {
        spaceId: run.spaceId,
        userId: run.userId,
        botId: target.id,
        threadId: targetThreadId,
        trigger: "bot_message",
        status: { in: [...WORKING_RUN_STATUSES] },
      },
      select: stopTeammateRunSelect,
    });
    const ownDelegated = candidatesToStop.filter((candidate) => {
      if (!candidate.sourceMessage) return false;
      return storedMessageBlocks(candidate.sourceMessage).some(
        (block) => block.kind === "bot_message_received" && block.fromBotId === sender.id,
      );
    });
    if (ownDelegated.length === 0) {
      return {
        runIds: [] as string[],
        computers: [],
        leases: [],
        eventSeq: null as number | null,
        stoppedHelpers: [],
      };
    }

    const cancelled = await cancelRunsInTransaction(
      tx,
      ownDelegated.map(({ sourceMessage: _sourceMessage, ...fields }) => fields),
      new Date(),
    );
    const ids = cancelled.map((entry) => entry.id);

    const leases = ids.length
      ? await tx.computerExecutionLease.findMany({
          where: { runId: { in: ids } },
          select: { computerId: true, botId: true, runId: true, fence: true },
        })
      : [];
    const computers = leases.length
      ? await tx.computer.findMany({
          where: { id: { in: [...new Set(leases.map((lease) => lease.computerId))] } },
          select: { id: true, homeKey: true, kind: true, providerRef: true },
        })
      : [];

    let eventSeq: number | null = null;
    for (const entry of cancelled) {
      const event = await appendEventInTransaction(tx, {
        spaceId: run.spaceId,
        threadId: targetThreadId,
        botId: entry.botId,
        type: "run.cancelled",
        runId: entry.id,
        payload: {},
      });
      eventSeq = event.seq;
    }
    if (ids.length) {
      await tx.event.deleteMany({
        where: {
          ...transientRunEventsWhere(),
          runId: { in: ids },
        },
      });
    }
    return {
      runIds: ids,
      computers,
      leases,
      eventSeq,
      stoppedHelpers: [],
    };
  }, THREAD_LOCK_TRANSACTION_OPTIONS);

  if (stop.runIds.length > 0) {
    await finishThreadStop(deps, run, { threadId: targetThreadId }, stop);
  }
  return {
    ok: true as const,
    botId: target.id,
    name: target.name,
    stoppedCount: stop.runIds.length,
    runIds: stop.runIds,
  };
}
