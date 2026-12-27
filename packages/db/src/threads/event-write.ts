import { hasThinkingActivityMarker, ThreadActivityPayloadSchema } from "@rakazo/contracts";
import { isRunTerminalEvent, sanitizeJsonValue } from "@rakazo/core";
import type { Prisma } from "../database/client.js";
import { isRecordNotFound } from "../database/prisma-errors.js";
import { isRunResponse } from "../runs/run-timing.js";
import type { AppendEventInput } from "./events.js";
import {
  assertRunCanWriteHistory,
  assertRunIsCancelled,
  RunHistoryWriteError,
} from "./messages.js";

export async function appendEventInTransaction(
  tx: Prisma.TransactionClient,
  input: AppendEventInput & { visibleTurnCache?: string },
) {
  const activity = isActivityEvent(input);
  const thread = await tx.thread
    .update({
      where: { id: input.threadId },
      data: {
        nextEventSeq: { increment: 1 },
        ...(input.visibleTurnCache ? { visibleTurnCacheJson: input.visibleTurnCache } : {}),
      },
      select: { nextEventSeq: true },
    })
    .catch((error: unknown) => {
      if (input.runId && isRecordNotFound(error)) throw new RunHistoryWriteError();
      throw error;
    });
  // run.cancelled is appended after the run row already reads cancelled, so it
  // asserts the terminal status where every other event needs a writable run.
  const run =
    input.type === "run.cancelled"
      ? await assertRunIsCancelled(tx, input.runId)
      : await assertRunCanWriteHistory(tx, input.runId, {
          allowCancelled: input.allowCancelledRun,
          lease: input.lease,
        });
  if (activity && (run?.status !== "running" || run.leaseOwner !== input.lease?.owner))
    throw new RunHistoryWriteError();
  const firstResponseAt = run?.firstResponseAt;
  // A queued run can end before clients see it start. Sweeps can also append out of end order.
  const terminal = isRunTerminalEvent(input);
  const waiting =
    input.type === "run.waiting_input" || input.type === "computer.takeover.requested";
  const payload = sanitizeJsonValue(
    run && (terminal || waiting) && run.createdAt
      ? {
          ...input.payload,
          trigger: run.trigger,
          runCreatedAt: run.createdAt.toISOString(),
          ...(terminal ? { completedAt: run.completedAt?.toISOString() ?? null } : {}),
        }
      : input.payload,
  );
  const event = await tx.event.create({
    data: {
      spaceId: input.spaceId,
      threadId: input.threadId,
      botId: input.botId,
      seq: thread.nextEventSeq - 1,
      type: input.type,
      payload: payload as Prisma.InputJsonValue,
      runId: input.runId,
    },
  });
  const firstResponse = Boolean(
    input.runId &&
      !firstResponseAt &&
      isRunResponse(input.type, input.payload) &&
      (
        await tx.run.updateMany({
          where: { id: input.runId, firstResponseAt: null },
          data: { firstResponseAt: event.createdAt },
        })
      ).count === 1,
  );
  return { ...event, firstResponse };
}

/** Thinking markers come only from the run's current lease holder. */
export function isActivityEvent(input: AppendEventInput): boolean {
  if (input.type !== "thread.meta" || !hasThinkingActivityMarker(input.payload)) return false;
  ThreadActivityPayloadSchema.parse(input.payload);
  if (!input.runId || !input.lease) throw new RunHistoryWriteError();
  return true;
}
