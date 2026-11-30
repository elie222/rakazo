import type { Prisma } from "../database/client.js";

/**
 * True when every run in `runIds` waits in the group thread `threadId` on someone other than
 * `answeredByUserId`. A plain group message answers the sender's own question and leaves such
 * runs on their cards, so a card they posted after that question does not make it stale. One
 * read decides every card: a run of a bot chat, or one that no longer waits, counts as none.
 */
export async function allWaitOnOtherMembers(
  tx: Prisma.TransactionClient,
  input: { threadId: string; runIds: string[]; answeredByUserId: string },
): Promise<boolean> {
  if (!input.runIds.length) return true;
  const waiting = await tx.run.findMany({
    where: {
      id: { in: input.runIds },
      status: "waiting_input",
      userId: { not: input.answeredByUserId },
      thread: { id: input.threadId, groupId: { not: null } },
    },
    select: { id: true },
  });
  const ids = new Set(waiting.map((run) => run.id));
  return input.runIds.every((runId) => ids.has(runId));
}
