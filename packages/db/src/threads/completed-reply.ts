import type { MessageBlock } from "@rakazo/contracts";
import type { Prisma } from "../database/client.js";

/** Stamps one turn-level wall-clock duration on the final tool block. */
export function completedRunBlocks(
  blocks: MessageBlock[],
  startedAt: Date | null,
  completedAt: Date,
): MessageBlock[] {
  if (!startedAt) return blocks;
  const durationMs = completedAt.getTime() - startedAt.getTime();
  if (!Number.isFinite(durationMs) || durationMs < 0) return blocks;
  const index = blocks.findLastIndex((block) => block.kind === "steps");
  if (index < 0) return blocks;
  return blocks.map((block, blockIndex) =>
    blockIndex === index && block.kind === "steps"
      ? { ...block, durationMs: Math.round(durationMs) }
      : block,
  );
}

/** One-shot cleanup deletes the routine before delivery. Pin only its owner's own final reply. */
export async function pinRoutineReply(
  tx: Prisma.TransactionClient,
  routineId: string,
  userId: string,
  { spaceId, botId, runId }: { spaceId: string; botId: string; runId: string },
  messageId: string,
) {
  const enabled = await tx.routine.findFirst({
    where: { id: routineId, spaceId, botId, userId, sendToMessagingApp: true },
    select: { id: true },
  });
  if (!enabled) return;
  const identity = await tx.messagingIdentity.findUnique({
    where: { botId_userId: { botId, userId }, spaceId },
    select: { id: true },
  });
  if (!identity) return;
  await tx.run.update({
    where: { id: runId },
    data: { routineReplyMessageId: messageId, routineReplyIdentityId: identity.id },
  });
}
