import { sanitizeJsonValue } from "@rakazo/core";
import type { Prisma, PrismaClient } from "../database/client.js";
import { createRowId } from "../database/row-id.js";
import { storedText } from "../database/text-sanitization.js";
import { contentEncryptionOf } from "../encryption/content-encryption.js";
import { appendEventInTransaction } from "./events.js";

/**
 * The caller holds the thread lock and has inserted the source message for this turn.
 * An idle thread can save the work and receipt together without reading back the new run.
 */
export async function queueChatTurn(
  prisma: PrismaClient,
  tx: Prisma.TransactionClient,
  input: {
    spaceId: string;
    threadId: string;
    botId: string;
    userId: string;
    reservedRunId: string | null;
    messageId: string;
    prompt: string;
    clientNonce?: string;
    payload: Record<string, unknown>;
  },
) {
  const { spaceId, threadId, botId, userId } = input;
  const runId = input.reservedRunId;
  // Routing around active work may retire a question or detach a pending reply.
  // Keep that less common path on the normal transactional writes.
  if (!runId) {
    const owner = { spaceId, threadId, botId, userId };
    const task = await tx.task.create({
      data: { ...owner, prompt: input.prompt, status: "queued" },
    });
    const run = await tx.run.create({
      data: {
        ...owner,
        taskId: task.id,
        status: "queued",
        trigger: "user",
        clientNonce: input.clientNonce,
        sourceMessageId: input.messageId,
      },
    });
    await tx.message.update({ where: { id: input.messageId }, data: { runId: run.id } });
    const event = await appendEventInTransaction(tx, {
      spaceId,
      botId,
      threadId,
      runId: run.id,
      type: "thread.message.created",
      payload: { ...input.payload, runIds: [run.id] },
    });
    return { run: { ...run, newlyQueued: true }, eventSeq: event.seq };
  }
  const task = { id: createRowId(), spaceId, threadId, prompt: storedText(input.prompt) };
  const event = {
    id: createRowId(),
    spaceId,
    threadId,
    botId,
    payload: sanitizeJsonValue({ ...input.payload, runIds: [runId] }),
  };
  const encryption = contentEncryptionOf(prisma);
  const [work, receipt] = await Promise.all([
    encryption?.sealRow("Task", task) ?? task,
    encryption?.sealRow("Event", event) ?? event,
  ]);
  const [inserted] = await tx.$queryRaw<Array<{ seq: number }>>`
    WITH next AS (
      UPDATE threads SET "nextEventSeq" = "nextEventSeq" + 1
      WHERE id = ${threadId} AND "spaceId" = ${spaceId}
      RETURNING "nextEventSeq" - 1 AS seq
    ), task AS (
      INSERT INTO tasks (id, "spaceId", "threadId", "botId", "userId", prompt, status, "updatedAt")
      SELECT ${task.id}, ${spaceId}, ${threadId}, ${botId}, ${userId}, ${work.prompt}, 'queued', now()
      FROM next RETURNING id
    ), queued AS (
      INSERT INTO runs (id, "spaceId", "threadId", "botId", "userId", "taskId", status, trigger,
                        "clientNonce", "sourceMessageId", "updatedAt")
      SELECT ${runId}, ${spaceId}, ${threadId}, ${botId}, ${userId}, task.id, 'queued', 'user',
             ${input.clientNonce ?? null}, ${input.messageId}, now()
      FROM task RETURNING id
    )
    INSERT INTO events (id, "spaceId", "threadId", "botId", seq, type, payload, "runId")
    SELECT ${event.id}, ${spaceId}, ${threadId}, ${botId}, next.seq, 'thread.message.created',
           ${JSON.stringify(receipt.payload)}::jsonb, queued.id
    FROM next CROSS JOIN queued RETURNING seq`;
  if (!inserted) throw new Error("Unable to queue chat");
  return {
    run: {
      id: runId,
      taskId: task.id,
      userId,
      status: "queued",
      trigger: "user",
      newlyQueued: true,
    },
    eventSeq: inserted.seq,
  };
}
