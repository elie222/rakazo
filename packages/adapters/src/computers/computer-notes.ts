import type { PrismaClient, ThreadEvents } from "@autobots/db";
import {
  appendEventInTransaction,
  createThreadMessageInTransaction,
  isUniqueViolation,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@autobots/db";
import { getLogger } from "@autobots/logging";

/**
 * A computer past its limit that still cannot be saved and stopped keeps running until someone
 * acts, so its bots' threads say so once per running stretch and every failed check reports it.
 */
export async function reportStuckComputer(
  deps: { prisma: PrismaClient; events: ThreadEvents },
  computer: { id: string; kind: string; spaceId: string; runningSince: Date | null },
  error: unknown,
): Promise<void> {
  getLogger().error("computer.stuck", error, {
    "computer.id": computer.id,
    provider: computer.kind,
  });
  await postComputerNote(
    deps,
    computer,
    `computer-stuck:${computer.id}:${computer.runningSince?.toISOString() ?? ""}`,
    "The computer could not be saved and stopped, so it is still running. Recover it to start again from its last save.",
  );
}

/** Posts a system note once per `clientNonce` to the thread of every bot on the computer. */
export async function postComputerNote(
  deps: { prisma: PrismaClient; events: ThreadEvents },
  computer: { id: string; spaceId: string },
  clientNonce: string,
  text: string,
): Promise<void> {
  const blocks = [{ kind: "meta" as const, text }];
  const bots = await deps.prisma.bot.findMany({
    where: { computerId: computer.id },
    select: { id: true, thread: { select: { id: true } } },
  });
  for (const bot of bots) {
    if (!bot.thread) continue;
    const threadId = bot.thread.id;
    try {
      const seq = await deps.prisma.$transaction(async (tx) => {
        const existing = await tx.message.findUnique({
          where: { threadId_clientNonce: { threadId, clientNonce } },
          select: { id: true },
        });
        if (existing) return undefined;
        const message = await createThreadMessageInTransaction(tx, {
          threadId,
          botId: bot.id,
          role: "system",
          blocks,
          clientNonce,
        });
        const event = await appendEventInTransaction(tx, {
          spaceId: computer.spaceId,
          threadId,
          botId: bot.id,
          type: "thread.message.created",
          payload: { messageId: message.id, role: "system", blocks },
        });
        return event.seq;
      }, THREAD_LOCK_TRANSACTION_OPTIONS);
      if (seq !== undefined) await deps.events.notify(threadId, seq);
    } catch (cause) {
      // A competing worker already wrote the same nonce. Other failures are retried next tick.
      if (!isUniqueViolation(cause)) {
        getLogger().error("computer.notice_failed", cause);
      }
    }
  }
}
