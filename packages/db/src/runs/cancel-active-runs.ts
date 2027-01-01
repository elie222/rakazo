import { ACTIVE_RUN_STATUSES } from "@rakazo/core";
import { expireComputerExecutionLeases } from "../computers/computers.js";
import type { Prisma, PrismaClient } from "../database/client.js";
import { lockRows } from "../database/row-locks.js";
import { transaction } from "../database/transaction-retry.js";
import { appendEventInTransaction, transientRunEventsWhere } from "../threads/append-event.js";
import type { ThreadEvents } from "../threads/events.js";
import { cancelRunsInTransaction } from "./cancel-runs.js";

type CancelledActiveRun = {
  id: string;
  taskId: string | null;
  userId: string;
  spaceId: string;
  botId: string;
  status: string;
  leaseExpiresAt: Date | null;
};

/**
 * Cancels matching active runs one chat at a time, locking each thread, re-checking the caller's
 * condition inside the transaction, expiring idle computer leases, appending `run.cancelled`
 * events, removing transient run events, and notifying after each thread commits.
 */
export async function cancelActiveRunsByThread(
  prisma: PrismaClient,
  events: Pick<ThreadEvents, "notify" | "publishSpaceChange">,
  options: {
    where: Prisma.RunWhereInput;
    runId?: string;
    stillActive: (tx: Prisma.TransactionClient) => Promise<boolean>;
    reason: string;
    eventPayload?: (run: CancelledActiveRun, isIdle: boolean) => Prisma.InputJsonObject;
    beforeEvents?: (
      tx: Prisma.TransactionClient,
      threadId: string,
      cancelled: readonly CancelledActiveRun[],
    ) => Promise<void>;
    afterEvents?: (
      tx: Prisma.TransactionClient,
      threadId: string,
      cancelled: readonly CancelledActiveRun[],
    ) => Promise<void>;
    /** Publish `"runs"` for each cancelled thread's space as it commits, or once for a single space after the loop. */
    publishSpaceChange: "per_thread" | { spaceId: string };
  },
): Promise<{ threads: number; runs: number }> {
  const activeWhere: Prisma.RunWhereInput = {
    ...options.where,
    status: { in: [...ACTIVE_RUN_STATUSES] },
    ...(options.runId ? { id: options.runId } : {}),
  };
  const threads = await prisma.run.findMany({
    where: activeWhere,
    distinct: ["threadId"],
    select: { threadId: true },
  });
  let cancelledThreads = 0;
  let cancelledRuns = 0;
  for (const { threadId } of threads) {
    const result = await transaction(prisma, async (tx) => {
      await lockRows(tx, { threads: threadId });
      if (!(await options.stillActive(tx))) return null;
      const runs = await tx.run.findMany({
        where: { ...activeWhere, threadId },
        select: {
          id: true,
          taskId: true,
          userId: true,
          spaceId: true,
          botId: true,
          status: true,
          leaseExpiresAt: true,
        },
      });
      const now = new Date();
      const cancelled = await cancelRunsInTransaction(tx, runs, now);
      if (!cancelled.length) return null;
      // A live worker releases its run's computer once it sees the cancellation. A waiting or
      // queued run has no worker, and one whose lease ran out lost its worker.
      const idle = new Set(
        cancelled
          .filter(
            (run) =>
              (run.status !== "leased" && run.status !== "running") ||
              !run.leaseExpiresAt ||
              run.leaseExpiresAt <= now,
          )
          .map((run) => run.id),
      );
      if (idle.size) {
        await expireComputerExecutionLeases(tx, { runId: { in: [...idle] } });
      }
      await options.beforeEvents?.(tx, threadId, cancelled);
      let seq = 0;
      for (const run of cancelled) {
        const event = await appendEventInTransaction(tx, {
          spaceId: run.spaceId,
          threadId,
          botId: run.botId,
          type: "run.cancelled",
          runId: run.id,
          payload: {
            reason: options.reason,
            ...options.eventPayload?.(run, idle.has(run.id)),
          },
        });
        seq = event.seq;
      }
      await options.afterEvents?.(tx, threadId, cancelled);
      await tx.event.deleteMany({
        where: { runId: { in: cancelled.map((run) => run.id) }, ...transientRunEventsWhere() },
      });
      return { seq, spaceId: cancelled[0]!.spaceId, count: cancelled.length };
    });
    if (!result) continue;
    cancelledThreads += 1;
    cancelledRuns += result.count;
    await events.notify(threadId, result.seq);
    if (options.publishSpaceChange === "per_thread") {
      await events.publishSpaceChange?.(result.spaceId, "runs");
    }
  }
  if (cancelledRuns > 0 && options.publishSpaceChange !== "per_thread") {
    await events.publishSpaceChange?.(options.publishSpaceChange.spaceId, "runs");
  }
  return { threads: cancelledThreads, runs: cancelledRuns };
}
