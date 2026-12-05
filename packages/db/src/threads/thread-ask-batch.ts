import type { Prisma } from "../database/client.js";
import type { TextAnswerableAsk } from "./thread-ask.js";
import { isTextAnswerableAsk, PENDING_ASK_SCAN, pendingAskIn } from "./thread-ask.js";

/**
 * The text-answerable card of each waiting run that has one, read for many runs at once with the
 * classification of `findTextAnswerableAsk`. One SQL pass names each run's newest bot messages by
 * count, so no shared window in `seq` numbers can drop a card when other messages, or the run's
 * own later posts, pushed the thread forward; the rows then load through Prisma, so content
 * encryption and row-level security read every block as a single lookup would.
 */
export async function findTextAnswerableAsks(
  tx: Prisma.TransactionClient,
  input: { threadId: string; runIds: string[] },
): Promise<Map<string, TextAnswerableAsk>> {
  const answerable = new Map<string, TextAnswerableAsk>();
  if (!input.runIds.length) return answerable;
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
  if (!ids.length) return answerable;
  const messages = await tx.message.findMany({
    where: { id: { in: ids } },
    orderBy: { seq: "desc" },
    select: { id: true, runId: true, blocks: true },
  });
  // One pass, newest message first: the first pending ask of a run is the card that
  // `findTextAnswerableAsk` scans, whatever kind of card it is.
  const decided = new Set<string>();
  for (const message of messages) {
    if (!message.runId || decided.has(message.runId)) continue;
    const found = pendingAskIn(message);
    if (!found) continue;
    decided.add(message.runId);
    if (isTextAnswerableAsk(found.ask))
      answerable.set(message.runId, { messageId: message.id, pendingAsk: found.ask });
  }
  return answerable;
}
