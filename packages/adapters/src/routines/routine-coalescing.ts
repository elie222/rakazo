import type { Actor } from "@rakazo/contracts";
import type { Prisma } from "@rakazo/db";
import { appendEventInTransaction } from "@rakazo/db";

/**
 * The run key of a test run. The caller's id keeps another member from ever taking it, and the
 * previous release wrote `routine-test:<client nonce>` as given, so it can never write this prefix.
 */
export function routineTestRunNonce(actor: Pick<Actor, "userId">, clientNonce: string): string {
  return `routine-run:${actor.userId}:${clientNonce}`;
}

/** The run outlives a spent one-shot routine. Only the scheduler issues this nonce. */
export const ONE_SHOT_NONCE_PREFIX = "routine-once:";

export const WATCH_NONCE_PREFIX = "routine-watch:";
const TIMER_NONCE_PREFIX = "routine-timer:";
/** Only the scheduler issues these, in the transaction that verifies the routine owner. */
export function scheduledRunNonce(nonce: string | null) {
  return (
    nonce?.startsWith(ONE_SHOT_NONCE_PREFIX) ||
    nonce?.startsWith(TIMER_NONCE_PREFIX) ||
    nonce?.startsWith(WATCH_NONCE_PREFIX)
  );
}

/** Reserved provenance for recurring timer ticks; manual/event/retry runs never use it. */
export function routineTimerNonce(routineId: string, scheduledFor: string): string {
  return `${TIMER_NONCE_PREFIX}${routineId}:${scheduledFor}`;
}

/** The scheduled occurrence a recurring timer run was created for, if it is one. */
export function routineTimerScheduledFor(
  routineId: string,
  clientNonce: string | null | undefined,
): Date | undefined {
  const prefix = routineTimerNonce(routineId, "");
  if (!clientNonce?.startsWith(prefix)) return undefined;
  const scheduledFor = new Date(clientNonce.slice(prefix.length));
  return Number.isFinite(scheduledFor.getTime()) ? scheduledFor : undefined;
}

const BATCH_SIZE = 100;

/**
 * Call while holding the routine row lock. Keep at most one unstarted catch-up
 * for the same work; never fold an event, manual test, retry, or actually attempted run.
 */
export async function findPendingRoutineTick(
  tx: Prisma.TransactionClient,
  config: {
    routineId: string;
    spaceId: string;
    botId: string;
    userId: string;
    threadId: string;
    prompt: string;
    modelProvider?: string;
    modelId?: string;
    thinkingLevel?: string | null;
    modelPinned?: true;
  },
) {
  // Cancellation records an event on the thread. Take that lock before any queued run rows.
  await tx.$queryRaw`SELECT id FROM threads WHERE id = ${config.threadId} FOR NO KEY UPDATE`;
  const pristine: Prisma.RunWhereInput = {
    routineId: config.routineId,
    // Older firings did not distinguish recurring ticks from one-shot schedules.
    // Preserve all ambiguous legacy work, even when routine.fired was recorded.
    clientNonce: { startsWith: routineTimerNonce(config.routineId, "") },
    spaceId: config.spaceId,
    botId: config.botId,
    userId: config.userId,
    threadId: config.threadId,
    trigger: "routine",
    status: "queued",
    retryOfRunId: null,
    sourceMessageId: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    completedAt: null,
    firstResponseAt: null,
    checkpoint: null,
    error: null,
    modelProvider: config.modelProvider ?? null,
    modelId: config.modelId ?? null,
    thinkingLevel: config.thinkingLevel ?? null,
    modelPinned: config.modelPinned ?? false,
    attempts: { none: {} },
    effects: { none: {} },
    steeringMessages: { none: {} },
    task: { status: "queued" },
  };
  // Encrypted prompts can only be compared after reading. Older prompts must not
  // consume the transaction budget of one retained run and up to 99 cancellations.
  let retained: { id: string; taskId: string } | null = null;
  const cancelledEvents: { threadId: string; seq: number }[] = [];
  // Keyset paging: a cursor row claimed by dispatch between pages would make `skip` drop a run.
  let after: { createdAt: Date; id: string } | undefined;
  while (true) {
    const page = await tx.run.findMany({
      where: after
        ? {
            ...pristine,
            OR: [
              { createdAt: { gt: after.createdAt } },
              { createdAt: after.createdAt, id: { gt: after.id } },
            ],
          }
        : pristine,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: {
        id: true,
        taskId: true,
        leaseFence: true,
        updatedAt: true,
        createdAt: true,
        task: { select: { prompt: true } },
      },
      take: BATCH_SIZE,
    });
    const candidates = page.filter(({ task }) => task.prompt === config.prompt);
    const leases = candidates.length
      ? await tx.computerExecutionLease.findMany({
          where: {
            runId: { in: candidates.map((candidate) => candidate.id) },
            expiresAt: { gt: new Date() },
          },
          select: { runId: true },
        })
      : [];
    const held = new Set(leases.map(({ runId }) => runId));
    for (const candidate of candidates) {
      // A stale pre-attempt timestamp/fence does not prove execution. Attempts,
      // effects, checkpoints and live computer ownership do.
      if (held.has(candidate.id)) continue;
      // Dispatch can race the earlier read. Lock and recheck, including its exact
      // fence, so work claimed since the selection is never folded or cancelled.
      const locked = await tx.run.updateMany({
        where: { ...pristine, id: candidate.id, leaseFence: candidate.leaseFence },
        data: retained
          ? {
              status: "cancelled",
              completedAt: new Date(),
              wakeAt: null,
              leaseFence: { increment: 1 },
            }
          : { updatedAt: candidate.updatedAt },
      });
      if (locked.count !== 1) continue;
      if (!retained) {
        retained = { id: candidate.id, taskId: candidate.taskId };
        continue;
      }
      // Keep historical rows and terminal events; only redundant, unstarted timer
      // occurrences disappear from the runnable backlog.
      await tx.task.updateMany({
        where: { id: candidate.taskId, status: "queued", runs: { every: { status: "cancelled" } } },
        data: { status: "cancelled" },
      });
      const event = await appendEventInTransaction(tx, {
        spaceId: config.spaceId,
        threadId: config.threadId,
        botId: config.botId,
        type: "run.cancelled",
        runId: candidate.id,
        payload: { reason: "routine_coalesced", supersededByRunId: retained.id },
      });
      cancelledEvents.push({ threadId: config.threadId, seq: event.seq });
      if (cancelledEvents.length === BATCH_SIZE - 1) return { ...retained, cancelledEvents };
    }
    if (page.length < BATCH_SIZE) break;
    after = page.at(-1)!;
  }
  return retained && { ...retained, ...(cancelledEvents.length ? { cancelledEvents } : {}) };
}
