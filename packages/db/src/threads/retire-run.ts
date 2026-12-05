import type { MessageBlock } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES } from "@rakazo/core";
import type { Prisma } from "../database/client.js";
import { deleteRunSecretsInTransaction } from "../runs/run-secrets.js";
import { RUN_TURN_CHECKPOINT_KIND } from "../runs/run-turn-checkpoint.js";
import { appendEventInTransaction } from "./events.js";

/** A message whose open cards were closed for a retired run: the row to store and its blocks. */
export interface RetiredCardMessage {
  id: string;
  stored: Prisma.InputJsonArray;
  blocks: MessageBlock[];
}

/**
 * Cancels a waiting run the conversation moved past and saves its closed cards. The caller holds
 * the thread row lock and has already decided how each card closes. False when the run no longer
 * waits.
 */
export async function retireWaitingRunInTransaction(
  tx: Prisma.TransactionClient,
  input: { spaceId: string; threadId: string; botId: string; runId: string },
  run: { taskId: string; userId: string },
  cards: RetiredCardMessage[],
): Promise<boolean> {
  const now = new Date();
  const retired = await tx.run.updateMany({
    where: {
      id: input.runId,
      spaceId: input.spaceId,
      threadId: input.threadId,
      botId: input.botId,
      status: "waiting_input",
    },
    data: {
      status: "cancelled",
      completedAt: now,
      checkpoint: null,
      leaseOwner: null,
      leaseExpiresAt: null,
    },
  });
  if (retired.count !== 1) return false;
  await tx.externalEffect.deleteMany({
    where: { runId: input.runId, kind: RUN_TURN_CHECKPOINT_KIND, status: RUN_TURN_CHECKPOINT_KIND },
  });
  await deleteRunSecretsInTransaction(tx, [
    { id: input.runId, userId: run.userId, spaceId: input.spaceId },
  ]);
  await tx.attempt.updateMany({
    where: { runId: input.runId, status: "waiting_input" },
    data: { status: "cancelled", finishedAt: now },
  });
  await tx.task.updateMany({
    where: { id: run.taskId, runs: { none: { status: { in: [...ACTIVE_RUN_STATUSES] } } } },
    data: { status: "cancelled" },
  });
  const event = {
    spaceId: input.spaceId,
    threadId: input.threadId,
    botId: input.botId,
    runId: input.runId,
  };
  for (const card of cards) {
    await tx.message.update({ where: { id: card.id }, data: { blocks: card.stored } });
    await appendEventInTransaction(tx, {
      ...event,
      type: "thread.message.updated",
      allowCancelledRun: true,
      payload: { messageId: card.id, role: "bot", blocks: card.blocks },
    });
  }
  await appendEventInTransaction(tx, { ...event, type: "run.cancelled", payload: {} });
  return true;
}
