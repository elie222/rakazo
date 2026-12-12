import type { MessageBlock } from "@rakazo/contracts";
import { isApprovalAskBlock, isConversationalRun, isSecretAskBlock } from "@rakazo/core";
import { recordSecurityEvent } from "../account/security-events.js";
import type { Prisma } from "../database/client.js";
import { changeMessageBlocks, readMessageBlocks } from "./message-blocks.js";
import type { RetiredCardMessage } from "./retire-run.js";
import { retireWaitingRunInTransaction } from "./retire-run.js";
import { SUPERSEDED_APPROVAL_RESULT, SUPERSEDED_SECRET_RESULT } from "./superseded-card.prompt.js";
import { commitAnswerRunInput } from "./thread-ask.js";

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

/** An approval a newer message closed, denied; recorded once that message's transaction commits. */
export interface SupersededApproval {
  runId: string;
  userId: string;
  spaceId: string;
  effectId: string;
  effectKind: string;
}

/** Records each approval a newer message denied, after the transaction that denied it commits. */
export async function recordSupersededApprovals(approvals: SupersededApproval[]): Promise<void> {
  for (const approval of approvals) {
    await recordSecurityEvent({
      type: "approval.decided",
      userId: approval.userId,
      spaceId: approval.spaceId,
      metadata: {
        decision: "deny",
        effectKind: approval.effectKind,
        effectId: approval.effectId,
        runId: approval.runId,
        by: "new_message",
      },
    });
  }
}

/** Every card the run still waits on, across its messages. */
async function openCards(
  tx: Prisma.TransactionClient,
  input: { threadId: string; runId: string },
): Promise<Array<{ messageId: string; ask: Ask }>> {
  const messages = await tx.message.findMany({
    where: { threadId: input.threadId, runId: input.runId, role: "bot" },
    select: { id: true, blocks: true },
  });
  return messages.flatMap((message) =>
    readMessageBlocks(message).blocks.flatMap((block) =>
      block.kind === "ask" && block.status !== "answered"
        ? [{ messageId: message.id, ask: block }]
        : [],
    ),
  );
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
): Promise<SupersededApproval[] | null> {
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
  if (!committed) return null;
  const { approval } = committed;
  return approval
    ? [
        {
          runId: run.id,
          userId: run.userId,
          spaceId: run.spaceId,
          effectId: approval.effectId,
          effectKind: approval.effectKind,
        },
      ]
    : [];
}

/** Ends a waiting run the same way: every open card closes unanswered, nothing is stored. */
async function retireSupersededRun(
  tx: Prisma.TransactionClient,
  input: { threadId: string; botId: string },
  run: WaitingRun,
): Promise<SupersededApproval[]> {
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
  if (!retired) return [];
  await tx.externalEffect.updateMany({
    where: { runId: run.id, spaceId: run.spaceId, kind: "request_secret", status: "intended" },
    data: { status: "completed", result: SUPERSEDED_SECRET_RESULT },
  });
  if (!approvalIds.length) return [];
  const pending = {
    id: { in: approvalIds },
    runId: run.id,
    spaceId: run.spaceId,
    status: "intended",
  };
  const denied = await tx.externalEffect.findMany({
    where: pending,
    select: { id: true, kind: true },
  });
  await tx.externalEffect.updateMany({
    where: pending,
    data: { status: "denied", result: SUPERSEDED_APPROVAL_RESULT },
  });
  return denied.map((effect) => ({
    runId: run.id,
    userId: run.userId,
    spaceId: run.spaceId,
    effectId: effect.id,
    effectKind: effect.kind,
  }));
}

/** The sender's waiting conversational runs that wait on a click card, newest first. */
async function runsPastClickCards(
  tx: Prisma.TransactionClient,
  input: { threadId: string; botId: string; actorUserId: string; runIds: string[] },
): Promise<Array<{ run: WaitingRun; cards: Array<{ messageId: string; ask: Ask }> }>> {
  if (!input.runIds.length) return [];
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
  const waiting = [];
  for (const run of newestFirst) {
    const cards = await openCards(tx, { threadId: input.threadId, runId: run.id });
    if (cards.some((card) => isClickCard(card.ask))) waiting.push({ run, cards });
  }
  return waiting;
}

/**
 * The run a new message would go on with past its click card when the message starts no other
 * run: the newest such run, when that card is the only one it waits on.
 */
export async function resumableClickCardRunId(
  tx: Prisma.TransactionClient,
  input: { threadId: string; botId: string; actorUserId: string; runIds: string[] },
): Promise<string | undefined> {
  const [newest] = await runsPastClickCards(tx, input);
  return newest?.cards.length === 1 ? newest.run.id : undefined;
}

/**
 * A typed message from the person a run works for moves past that run's click card, which only a
 * click answers, so the chat keeps one run. With `resume`, the newest waiting conversational run
 * closes its card and goes on with the message when that card is the only one it waits on; every
 * other such run ends with all its cards closed. Returns the run that goes on, which the caller
 * gives the message as steering, and the approvals denied, which the caller records once the
 * transaction commits. The caller holds the thread row lock.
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
): Promise<{ resumedId?: string; approvals: SupersededApproval[] }> {
  const approvals: SupersededApproval[] = [];
  let resumedId: string | undefined;
  let newest = input.resume;
  for (const { run, cards } of await runsPastClickCards(tx, input)) {
    // Resuming answers one card; a run waiting on more ends instead, so none stays open.
    const closed =
      newest && cards.length === 1
        ? await closeAndResume(tx, input.threadId, run, cards[0]!)
        : null;
    if (closed) resumedId = run.id;
    approvals.push(...(closed ?? (await retireSupersededRun(tx, input, run))));
    newest = false;
  }
  return { resumedId, approvals };
}
