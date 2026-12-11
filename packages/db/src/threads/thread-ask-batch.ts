import type { Prisma } from "../database/client.js";
import type { PendingAskMessage } from "./thread-ask.js";
import { isTextAnswerableAsk, PENDING_ASK_SCAN, pendingAskIn } from "./thread-ask.js";

/**
 * The newest pending card of each waiting run that has one. One SQL pass names each run's newest
 * bot messages by count, so no shared window in `seq` numbers can drop a card when other messages,
 * or the run's own later posts, pushed the thread forward; the rows then load through Prisma, so content
 * encryption and row-level security read every block as a single lookup would.
 */
export async function findPendingAsks(
  tx: Prisma.TransactionClient,
  input: { threadId: string; runIds: string[] },
): Promise<Map<string, PendingAskMessage>> {
  const pending = new Map<string, PendingAskMessage>();
  if (!input.runIds.length) return pending;
  // Duplicate caller ids would scan a run twice; one pass per run is enough.
  const uniqueRunIds = [...new Set(input.runIds)];
  // The `(runId, seq)` index answers each run's top rows without reading its whole history.
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT m.id FROM unnest(${uniqueRunIds}::text[]) AS r(run_id)
    CROSS JOIN LATERAL (
      SELECT id FROM messages
      WHERE "threadId" = ${input.threadId} AND "runId" = r.run_id AND role = 'bot'
      ORDER BY seq DESC
      LIMIT ${PENDING_ASK_SCAN}
    ) m`;
  const ids = rows.map((row) => row.id);
  if (!ids.length) return pending;
  const messages = await tx.message.findMany({
    where: { id: { in: ids } },
    orderBy: { seq: "desc" },
    select: { id: true, runId: true, blocks: true },
  });
  // One pass, newest message first: the first pending ask of a run is the card that
  // `findTextAnswerableAsk` scans, whatever kind of card it is.
  for (const message of messages) {
    if (!message.runId || pending.has(message.runId)) continue;
    const found = pendingAskIn(message);
    if (!found) continue;
    pending.set(message.runId, { messageId: message.id, pendingAsk: found.ask });
  }
  return pending;
}

export async function findTextAnswerableAsks(
  tx: Prisma.TransactionClient,
  input: { threadId: string; runIds: string[] },
) {
  const asks = await findPendingAsks(tx, input);
  return new Map([...asks].filter(([, { pendingAsk }]) => isTextAnswerableAsk(pendingAsk)));
}
