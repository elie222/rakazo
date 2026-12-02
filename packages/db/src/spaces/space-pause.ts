import { ACTIVE_RUN_STATUSES } from "@rakazo/core";
import { z } from "zod";
import { expireComputerExecutionLeases } from "../computers/computers.js";
import type { Prisma, PrismaClient } from "../database/client.js";
import { readJsonColumn } from "../database/json-column.js";
import { withTransactionRetry } from "../database/transaction-retry.js";
import { cancelRunsInTransaction } from "../runs/cancel-runs.js";
import type { ThreadEvents } from "../threads/events.js";
import { appendEventInTransaction, transientRunEventsWhere } from "../threads/events.js";
import { createPendingSteeringRun, releaseUnreadHandovers } from "../threads/thread-steering.js";
import { lockSpaceDeletion, SpacePausedError } from "./spaces.js";

/** Whether an operator has paused the Space. A missing Space is not paused. */
export async function spacePaused(
  db: Pick<PrismaClient, "space">,
  spaceId: string,
): Promise<boolean> {
  const space = await db.space.findUnique({ where: { id: spaceId }, select: { pausedAt: true } });
  return Boolean(space?.pausedAt);
}

export async function assertSpaceNotPaused(db: Pick<PrismaClient, "space">, spaceId: string) {
  if (await spacePaused(db, spaceId)) throw new SpacePausedError();
}

/**
 * Sets or clears the pause; false when the Space was already in that state. Takes the Space's
 * work lock as a deletion claim does, so work that checked the Space a moment ago commits first
 * and the caller's sweep of its runs sees it.
 */
export async function setSpacePaused(
  prisma: PrismaClient,
  spaceId: string,
  paused: boolean,
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await lockSpaceDeletion(tx, spaceId);
    const { count } = await tx.space.updateMany({
      where: { id: spaceId, pausedAt: paused ? null : { not: null } },
      data: { pausedAt: paused ? new Date() : null },
    });
    return count > 0;
  });
}

/**
 * Stops the active runs of a paused Space, one chat at a time, announcing each chat as soon as it
 * commits, and returns how many runs it cancelled. Pass `runId` to stop just that run. Nothing
 * waiting behind them starts: a paused Space starts no runs. A run working on a computer sees its
 * cancellation at its next check and releases the computer itself, like any stopped run.
 */
export async function cancelPausedSpaceRuns(
  prisma: PrismaClient,
  events: Pick<ThreadEvents, "notify" | "publishSpaceChange">,
  spaceId: string,
  runId?: string,
): Promise<number> {
  const where = {
    spaceId,
    status: { in: [...ACTIVE_RUN_STATUSES] },
    ...(runId ? { id: runId } : {}),
  };
  const threads = await prisma.run.findMany({
    where,
    distinct: ["threadId"],
    select: { threadId: true },
  });
  let cancelled = 0;
  for (const { threadId } of threads) {
    const stopped = await withTransactionRetry(() =>
      prisma.$transaction((tx) => cancelInThread(tx, threadId, where)),
    );
    if (!stopped) continue;
    cancelled += stopped.count;
    await events.notify(threadId, stopped.seq);
  }
  if (cancelled) await events.publishSpaceChange?.(spaceId, "runs");
  return cancelled;
}

async function cancelInThread(
  tx: Prisma.TransactionClient,
  threadId: string,
  where: Prisma.RunWhereInput & { spaceId: string },
): Promise<{ seq: number; count: number } | null> {
  await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR UPDATE`;
  // A resume can land between the caller's read and this lock.
  if (!(await spacePaused(tx, where.spaceId))) return null;
  const runs = await tx.run.findMany({
    where: { ...where, threadId },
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
  const idle = cancelled
    .filter(
      (run) =>
        (run.status !== "leased" && run.status !== "running") ||
        !run.leaseExpiresAt ||
        run.leaseExpiresAt <= now,
    )
    .map((run) => run.id);
  if (idle.length) await expireComputerExecutionLeases(tx, { runId: { in: idle } });
  let seq = 0;
  for (const run of cancelled) {
    // A live worker notices at its next lease renewal, so it stops before its old lease ends.
    const workerStopsBy = idle.includes(run.id) ? null : run.leaseExpiresAt;
    const event = await appendEventInTransaction(tx, {
      spaceId: run.spaceId,
      threadId,
      botId: run.botId,
      type: "run.cancelled",
      runId: run.id,
      payload: {
        reason: "space_paused",
        ...(workerStopsBy ? { workerStopsBy: workerStopsBy.toISOString() } : {}),
      },
    });
    seq = event.seq;
  }
  // As when a person stops a run: a routine's handover waits for the next turn.
  for (const run of cancelled) await releaseUnreadHandovers(tx, run.id);
  await tx.event.deleteMany({
    where: { runId: { in: cancelled.map((run) => run.id) }, ...transientRunEventsWhere() },
  });
  return { seq, count: cancelled.length };
}

/**
 * Queues the turn each chat of a resumed Space owes for messages that waited while it was paused,
 * and returns how many it queued. The job reconciler starts them.
 */
export async function queueSteeringAfterResume(
  prisma: PrismaClient,
  spaceId: string,
): Promise<number> {
  const waiting = await prisma.steeringMessage.findMany({
    where: { runId: null, message: { thread: { spaceId } } },
    select: { botId: true, message: { select: { threadId: true } } },
  });
  const chats = new Map(
    waiting.map(({ botId, message }) => [`${message.threadId}:${botId}`, { ...message, botId }]),
  );
  let queued = 0;
  for (const { threadId, botId } of chats.values()) {
    const runId = await withTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR UPDATE`;
        return createPendingSteeringRun(tx, { spaceId, threadId, botId });
      }),
    );
    if (runId) queued++;
  }
  return queued;
}

/** How far ahead a run worker renews its lease. */
const RUN_LEASE_MS = 5 * 60_000;

const stoppedRunPayload = z.object({
  reason: z.string().optional(),
  workerStopsBy: z.iso.datetime().optional(),
});

/**
 * When the last worker of a run this pause stopped is done writing, or null when none still is.
 * Until then the Space's database can still change.
 */
export async function pausedSpaceWorkersStopBy(
  db: Pick<PrismaClient, "event">,
  spaceId: string,
  pausedAt: Date,
): Promise<Date | null> {
  const events = await db.event.findMany({
    where: {
      spaceId,
      type: "run.cancelled",
      createdAt: { gte: pausedAt },
    },
    select: { id: true, payload: true, createdAt: true },
  });
  const now = Date.now();
  let latest: Date | null = null;
  for (const event of events) {
    const { reason, workerStopsBy } = readJsonColumn(
      stoppedRunPayload,
      event.payload,
      { table: "events", column: "payload", id: event.id },
      // Unreadable, it may still be a live worker's stop: assume the longest lease.
      {
        fallback: {
          reason: "space_paused",
          workerStopsBy: new Date(event.createdAt.getTime() + RUN_LEASE_MS).toISOString(),
        },
      },
    );
    const at = reason === "space_paused" && workerStopsBy ? new Date(workerStopsBy) : null;
    if (at && at.getTime() > now && (!latest || at > latest)) latest = at;
  }
  return latest;
}

/** Runs of the Space that have not ended. */
export function activeSpaceRunCount(db: Pick<PrismaClient, "run">, spaceId: string) {
  return db.run.count({ where: { spaceId, status: { in: [...ACTIVE_RUN_STATUSES] } } });
}
