import type { MessageBlock } from "@rakazo/contracts";
import { isApprovalAskBlock, isConversationalRun, isSecretAskBlock } from "@rakazo/core";
import { recordSecurityEvent } from "../account/security-events.js";
import type { Prisma } from "../database/client.js";
import { changeMessageBlocks } from "./message-blocks.js";
import type { RetiredCardMessage } from "./retire-run.js";
import { retireWaitingRunInTransaction } from "./retire-run.js";
import { SUPERSEDED_APPROVAL_RESULT, SUPERSEDED_SECRET_RESULT } from "./superseded-card.prompt.js";
import { commitAnswerRunInput, PENDING_ASK_SCAN, pendingAskIn } from "./thread-ask.js";

type Ask = Extract<MessageBlock, { kind: "ask" }>;

interface WaitingRun {
  id: string;
  spaceId: string;
  userId: string;
  taskId: string;
  trigger: string;
  updatedAt: Date;
}

/** A card only a click answers: a request for a secret, login or code, or an approval. */
function isClickCard(ask: Ask): boolean {
  return isSecretAskBlock(ask) || isApprovalAskBlock(ask);
}

async function pendingClickCard(
  tx: Prisma.TransactionClient,
  input: { threadId: string; runId: string },
): Promise<{ messageId: string; ask: Ask } | null> {
  const messages = await tx.message.findMany({
    where: { threadId: input.threadId, runId: input.runId, role: "bot" },
    orderBy: { seq: "desc" },
    take: PENDING_ASK_SCAN,
    select: { id: true, blocks: true },
  });
  for (const message of messages) {
    const found = pendingAskIn(message);
    if (found) return isClickCard(found.ask) ? { messageId: message.id, ask: found.ask } : null;
  }
  return null;
}

/**
 * Closes the card the way its person could, without a click: a secret request is dismissed and an
 * approval denied, never allowed. The run goes on and reads the new message as steering.
 */
async function closeAndResume(
  tx: Prisma.TransactionClient,
  threadId: string,
  run: WaitingRun,
  card: { messageId: string; ask: Ask },
): Promise<boolean> {
  const secret = isSecretAskBlock(card.ask);
  const committed = await commitAnswerRunInput(tx, {
    spaceId: run.spaceId,
    threadId,
    runId: run.id,
    messageId: card.messageId,
    answeredByUserId: run.userId,
    answer: secret ? "" : "deny",
    ...(secret ? { dismiss: true } : {}),
    superseded: true,
  });
  if (!committed) return false;
  if (committed.approval) {
    await recordSecurityEvent({
      type: "approval.decided",
      userId: run.userId,
      spaceId: run.spaceId,
      metadata: {
        decision: committed.approval.decision,
        effectKind: committed.approval.effectKind,
        effectId: committed.approval.effectId,
        runId: run.id,
        by: "new_message",
      },
    });
  }
  return true;
}

/** Ends an older waiting run the same way: every open card closes unanswered, nothing is stored. */
async function retireSupersededRun(
  tx: Prisma.TransactionClient,
  input: { threadId: string; botId: string },
  run: WaitingRun,
): Promise<void> {
  const messages = await tx.message.findMany({
    where: { threadId: input.threadId, runId: run.id, role: "bot" },
    select: { id: true, blocks: true },
  });
  const approvalIds: string[] = [];
  const cards: RetiredCardMessage[] = [];
  for (const message of messages) {
    const edited = changeMessageBlocks(message, (block) => {
      if (block.kind !== "ask" || block.status === "answered") return block;
      const approval = isApprovalAskBlock(block);
      if (approval && block.approvalEffectId) approvalIds.push(block.approvalEffectId);
      return {
        ...block,
        status: "answered" as const,
        answer: approval ? "deny" : "",
        ...(isSecretAskBlock(block) ? { dismissed: true as const } : {}),
        superseded: true as const,
      };
    });
    if (edited) cards.push({ id: message.id, stored: edited.stored, blocks: edited.blocks });
  }
  const retired = await retireWaitingRunInTransaction(
    tx,
    { spaceId: run.spaceId, threadId: input.threadId, botId: input.botId, runId: run.id },
    run,
    cards,
  );
  if (!retired) return;
  await tx.externalEffect.updateMany({
    where: { runId: run.id, spaceId: run.spaceId, kind: "request_secret", status: "intended" },
    data: { status: "completed", result: SUPERSEDED_SECRET_RESULT },
  });
  if (approvalIds.length)
    await tx.externalEffect.updateMany({
      where: { id: { in: approvalIds }, runId: run.id, spaceId: run.spaceId, status: "intended" },
      data: { status: "denied", result: SUPERSEDED_APPROVAL_RESULT },
    });
}

/**
 * A typed message from the person a run works for moves past that run's click card, which only a
 * click answers, so the chat keeps one run. With `resume`, the newest waiting conversational run
 * closes its card and goes on with the message; every other one ends. Returns the id of the run
 * that goes on, which the caller gives the message as steering. The caller holds the thread row
 * lock.
 */
export async function supersedeWaitingCardsInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    threadId: string;
    botId: string;
    actorUserId: string;
    runIds: string[];
    resume: boolean;
  },
): Promise<string | undefined> {
  if (!input.runIds.length) return undefined;
  const runs = await tx.run.findMany({
    where: {
      id: { in: input.runIds },
      threadId: input.threadId,
      botId: input.botId,
      userId: input.actorUserId,
      status: "waiting_input",
    },
    select: { id: true, spaceId: true, userId: true, taskId: true, trigger: true, updatedAt: true },
  });
  const newestFirst = runs
    .filter((run) => isConversationalRun(run.trigger))
    .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime() || b.id.localeCompare(a.id));
  let resumed: string | undefined;
  let newest = input.resume;
  for (const run of newestFirst) {
    const card = await pendingClickCard(tx, { threadId: input.threadId, runId: run.id });
    if (!card) continue;
    if (newest && (await closeAndResume(tx, input.threadId, run, card))) resumed = run.id;
    else await retireSupersededRun(tx, input, run);
    newest = false;
  }
  return resumed;
}
