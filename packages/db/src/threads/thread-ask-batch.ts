import { isPendingTakeoverComputer, isRunWaitingOnUser } from "@rakazo/core";
import type { Prisma } from "../database/client.js";
import { pendingAskIn, storedMessageBlocks } from "./message-blocks.js";
import type { TextAnswerableAsk } from "./thread-ask.js";
import { isTextAnswerableAsk, PENDING_ASK_SCAN } from "./thread-ask.js";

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
  const messages = await waitingRunMessages(
    tx,
    [...new Set(input.runIds)].map((id) => ({ id, threadId: input.threadId })),
  );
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

/** Match a wait to its actionable card even when newer turns have filled the thread. */
export async function waitingCardMessages(
  tx: Prisma.TransactionClient,
  runs: readonly { id: string; threadId: string; status: string }[],
) {
  const waiting = runs.filter((run) => isRunWaitingOnUser(run.status));
  const statuses = new Map(waiting.map((run) => [run.id, run.status]));
  const cards = new Map<string, { id: string; seq: number }>();
  for (const message of await waitingRunMessages(tx, waiting)) {
    const { runId } = message;
    if (!runId || cards.has(runId)) continue;
    const pending =
      statuses.get(runId) === "waiting_takeover"
        ? storedMessageBlocks(message).some(isPendingTakeoverComputer)
        : pendingAskIn(message);
    if (pending) cards.set(runId, { id: message.id, seq: message.seq });
  }
  return cards;
}

async function waitingRunMessages(
  tx: Prisma.TransactionClient,
  runs: { id: string; threadId: string }[],
) {
  if (!runs.length) return [];
  // The `(runId, seq)` index answers each run's top rows without reading its whole history.
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT m.id FROM unnest(${runs.map((run) => run.id)}::text[], ${runs.map((run) => run.threadId)}::text[]) AS r(run_id, thread_id)
    CROSS JOIN LATERAL (
      SELECT id FROM messages
      WHERE "threadId" = r.thread_id AND "runId" = r.run_id AND role = 'bot'
      ORDER BY seq DESC
      LIMIT ${PENDING_ASK_SCAN}
    ) m`;
  const ids = rows.map((row) => row.id);
  if (!ids.length) return [];
  return tx.message.findMany({
    where: { id: { in: ids } },
    orderBy: { seq: "desc" },
    select: { id: true, seq: true, runId: true, blocks: true },
  });
}
