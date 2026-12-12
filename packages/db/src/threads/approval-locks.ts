import type { Prisma } from "../database/client.js";

export async function lockApprovalThreads(tx: Prisma.TransactionClient, ids: string[]) {
  if (ids.length)
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ANY(${ids}::text[]) ORDER BY id FOR NO KEY UPDATE`;
}

// Retention and event writers take the thread first. Reread the surviving cards after locking.
export async function lockApprovalMessages(
  tx: Prisma.TransactionClient,
  cards: { id: string; threadId: string }[],
) {
  const threadIds = [...new Set(cards.map((card) => card.threadId))];
  const ids = cards.map((card) => card.id);
  await lockApprovalThreads(tx, threadIds);
  await tx.$queryRaw`SELECT id FROM messages WHERE id = ANY(${ids}::text[])
    AND "threadId" = ANY(${threadIds}::text[]) ORDER BY id FOR UPDATE`;
  return { threadId: { in: threadIds }, id: { in: ids } };
}
