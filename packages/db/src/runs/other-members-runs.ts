import type { Prisma } from "../database/client.js";

/** The runs behind these messages that belong to another member of the chat. */
export async function otherMembersRuns(
  tx: Prisma.TransactionClient,
  threadId: string,
  userId: string,
  messages: { runId: string | null }[],
): Promise<Set<string>> {
  const rows = await otherMembersRunsInThreads(tx, [threadId], userId, messages);
  return new Set(rows.map(({ id }) => id));
}

export async function otherMembersRunsInThreads(
  tx: Prisma.TransactionClient,
  threadIds: string[],
  userId: string,
  messages: { runId: string | null }[],
) {
  const ids = [...new Set(messages.flatMap(({ runId }) => (runId ? [runId] : [])))];
  if (!ids.length) return [];
  return tx.run.findMany({
    where: { threadId: { in: threadIds }, id: { in: ids }, userId: { not: userId } },
    select: { id: true, threadId: true },
  });
}
