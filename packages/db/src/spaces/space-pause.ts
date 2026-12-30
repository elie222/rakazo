import { ACTIVE_RUN_STATUSES } from "@rakazo/core";
import { z } from "zod";
import type { PrismaClient } from "../database/client.js";
import { readJsonColumn } from "../database/json-column.js";
import { lockRows } from "../database/row-locks.js";
import { transaction } from "../database/transaction-retry.js";
import { cancelActiveRunsByThread } from "../runs/cancel-active-runs.js";
import type { ThreadEvents } from "../threads/events.js";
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
  const { runs } = await cancelActiveRunsByThread(prisma, events, {
    where: { spaceId },
    runId,
    // A resume can land between the caller's read and the thread lock.
    stillActive: (tx) => spacePaused(tx, spaceId),
    reason: "space_paused",
    eventPayload: (run, isIdle) => {
      // A live worker notices at its next lease renewal, so it stops before its old lease ends.
      const workerStopsBy = isIdle ? null : run.leaseExpiresAt;
      return workerStopsBy ? { workerStopsBy: workerStopsBy.toISOString() } : {};
    },
    // As when a person stops a run: a routine's handover waits for the next turn.
    afterEvents: async (tx, _threadId, cancelledRuns) => {
      for (const run of cancelledRuns) await releaseUnreadHandovers(tx, run.id);
    },
    publishSpaceChange: { spaceId },
  });
  return runs;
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
    const runId = await transaction(prisma, async (tx) => {
      await lockRows(tx, { threads: threadId });
      return createPendingSteeringRun(tx, { spaceId, threadId, botId });
    });
    if (runId) queued++;
  }
  return queued;
}

/** Wider than any gap between the app's clock, which stamps the pause, and the database's. */
const CLOCK_SKEW_MS = 60 * 60_000;

const stoppedRunPayload = z.object({
  reason: z.unknown(),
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
      createdAt: { gte: new Date(pausedAt.getTime() - CLOCK_SKEW_MS) },
    },
    select: { id: true, payload: true },
  });
  const now = Date.now();
  let latest: Date | null = null;
  for (const event of events) {
    const { reason, workerStopsBy } = readJsonColumn(
      stoppedRunPayload,
      event.payload,
      { table: "events", column: "payload", id: event.id },
      // Unreadable, it could hide a live worker, so the operator must not be told it is safe.
      "reject",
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
