import { t } from "@lingui/core/macro";
import type { MessageBlock, ThreadMessage, ThreadSnapshot } from "@rakazo/contracts";
import {
  answerableAskMessageIds,
  callRunStatus,
  isActive,
  isApprovalAskBlock,
  isRunWorking,
} from "@rakazo/core";
import type { CallApproval } from "./call-state.js";

export function pendingApproval(
  snapshot: ThreadSnapshot,
  identity: string | null | undefined,
): CallApproval | undefined {
  if (!identity) return;
  const ids = answerableAskMessageIds(snapshot, identity);
  for (let i = snapshot.messages.length - 1; i >= 0; i--) {
    const message = snapshot.messages[i];
    if (!message?.runId || !ids.has(message.id)) continue;
    // The server answers the first open question in a message.
    const block = message.blocks.find((part) => part.kind === "ask" && part.status !== "answered");
    if (block?.kind === "ask" && isApprovalAskBlock(block))
      return { messageId: message.id, runId: message.runId, block };
  }
}

export function latestCallReply(thread: ThreadSnapshot | null, replyRunId: string | null) {
  const messages = thread?.messages ?? [];
  // Only what the bot wrote after the caller's latest turn answers it. A run that stopped on a
  // card keeps its live progress message after the card; that is not a reply.
  const turnIndex = messages.findLastIndex((message) => message.role === "user");
  return messages
    .slice(turnIndex + 1)
    .findLast(
      (message) =>
        message.role === "bot" &&
        !(message.id.startsWith("progress:") && replyFinished(thread, message)) &&
        (!replyRunId || message.runId === replyRunId),
    );
}

/**
 * A reply is only whole once its own run stopped. Speaking a message the run is
 * still streaming clips it, and later updates of the same id never get a turn.
 */
export function replyFinished(thread: ThreadSnapshot | null, message: ThreadMessage) {
  const run = thread?.activeRuns?.find((run) => run.id === message.runId) ?? thread?.run;
  if (!run) return true;
  if (message.runId && message.runId !== run.id) return true;
  return !isRunWorking(run.status);
}

/** How the caller answers a question the bot just read out. */
export function sayTheAnswer(ask: MessageBlock): string {
  return ask.kind === "ask" && ask.questions
    ? t`Say all your answers together.`
    : t`Say yes or no, or answer in a sentence.`;
}

/** One sentence after another, with a full stop only where the first has no ending of its own. */
export function thenSay(first: string, next: string): string {
  return /[.!?…]["'”’)\]]*\s*$/.test(first) ? `${first.trimEnd()} ${next}` : `${first}. ${next}`;
}

export function recordFinishedRuns(
  previous: ThreadSnapshot | null,
  next: ThreadSnapshot,
  finishedRunIds: Set<string>,
) {
  const nextRuns = [...(next.activeRuns ?? []), ...(next.run ? [next.run] : [])];
  for (const run of [...(previous?.activeRuns ?? []), ...(previous?.run ? [previous.run] : [])]) {
    if (
      isActive(run.status) &&
      !nextRuns.some((nextRun) => nextRun.id === run.id && isActive(nextRun.status))
    ) {
      finishedRunIds.add(run.id);
    }
  }
  for (const run of nextRuns) {
    if (isActive(run.status)) finishedRunIds.delete(run.id);
    else finishedRunIds.add(run.id);
  }
}

export function sameCallApproval(a: CallApproval | undefined, b: CallApproval | undefined) {
  return a?.block === b?.block && a?.messageId === b?.messageId;
}

export function runStillWorking(
  thread: ThreadSnapshot | null,
  runId: string,
  finishedRunIds: ReadonlySet<string>,
) {
  return !finishedRunIds.has(runId) && isRunWorking(callRunStatus(thread, runId));
}
