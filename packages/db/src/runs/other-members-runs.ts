import type { Prisma } from "../database/client.js";

/** The runs behind these messages that belong to another member of the chat. */
export async function otherMembersRuns(
  tx: Prisma.TransactionClient,
  threadId: string,
  userId: string,
  messages: { runId: string | null }[],
): Promise<Set<string>> {
  const ids = messages.flatMap(({ runId }) => (runId ? [runId] : []));
  if (!ids.length) return new Set();
  const rows = await tx.run.findMany({
    where: { threadId, id: { in: ids }, userId: { not: userId } },
    select: { id: true },
  });
  return new Set(rows.map(({ id }) => id));
}
