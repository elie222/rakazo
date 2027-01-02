import type { ThreadMessage } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";

/**
 * Returns message IDs that are currently queued in `steering_messages` with no
 * attached run and not yet claimed by a run.
 */
export async function queuedSteeringMessageIds(
  prisma: Pick<PrismaClient, "steeringMessage">,
  messageIds: readonly string[],
): Promise<Set<string>> {
  if (messageIds.length === 0) return new Set();
  const rows = await prisma.steeringMessage.findMany({
    where: {
      messageId: { in: [...messageIds] },
      claimedAt: null,
      runId: null,
    },
    select: { messageId: true },
  });
  return new Set(rows.map((row) => row.messageId));
}

/**
 * Marks messages whose IDs appear in `queuedIds` with `queued: true`.
 * Leaves non-queued messages unchanged.
 */
export function markQueuedMessages(
  messages: readonly ThreadMessage[],
  queuedIds: ReadonlySet<string>,
): ThreadMessage[] {
  if (queuedIds.size === 0) return [...messages];
  return messages.map((message) =>
    queuedIds.has(message.id) ? { ...message, queued: true } : message,
  );
}

export type CancelQueuedSteeringResult =
  | { ok: true; messageId: string }
  | { ok: false; error: "not_found" | "already_claimed" };

/**
 * Cancels an unclaimed, unattached queued steering message authored by `userId`.
 * Scoped strictly to the caller's `userId`, `spaceId`, and `threadId`.
 */
export async function cancelQueuedSteeringMessage(
  prisma: Pick<PrismaClient, "$transaction">,
  input: {
    messageId: string;
    threadId: string;
    spaceId: string;
    userId: string;
  },
): Promise<CancelQueuedSteeringResult> {
  return prisma.$transaction(async (tx) => {
    const existing = await tx.steeringMessage.findFirst({
      where: {
        messageId: input.messageId,
        userId: input.userId,
        message: {
          threadId: input.threadId,
          thread: { spaceId: input.spaceId },
        },
      },
      select: { id: true, claimedAt: true, runId: true },
    });
    if (!existing) return { ok: false, error: "not_found" };
    if (existing.claimedAt !== null || existing.runId !== null) {
      return { ok: false, error: "already_claimed" };
    }
    const deleted = await tx.steeringMessage.deleteMany({
      where: {
        id: existing.id,
        userId: input.userId,
        claimedAt: null,
        runId: null,
      },
    });
    if (deleted.count === 0) return { ok: false, error: "already_claimed" };
    return { ok: true, messageId: input.messageId };
  });
}
