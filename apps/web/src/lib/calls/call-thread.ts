import { t } from "@lingui/core/macro";
import type { MessageBlock, ProductEvent, ThreadMessage, ThreadSnapshot } from "@rakazo/contracts";
import {
  answerableAskMessageIds,
  callRunStatus,
  errorStatus,
  isActive,
  isApprovalAskBlock,
  isRunTerminalEvent,
  isRunWorking,
  isThreadSnapshotEvent,
  reduceThreadSnapshot,
  runThreadSubscription,
} from "@rakazo/core";
import {
  newLogoAvatarActivitySource,
  openLogoAvatarActivityFeed,
  webLogoAvatarActivity,
} from "../bots/logo-avatar-activity.js";
import type { RpcClient } from "../query/rpc.js";
import { recheckSessionOnUnauthorized } from "../query/rpc.js";
import type { CallApproval } from "./call-state.js";

export function secretAskPrompt(): string {
  return t`Hang up, then enter the code on screen.`;
}

export interface CallThreadFeed {
  controller: AbortController;
  load: () => Promise<ThreadSnapshot | null>;
}

/** Live feed for the bot on the call, independent of whichever thread is on screen. */
export function openCallThreadFeed(options: {
  botId: string;
  callId: string;
  client: RpcClient;
  isCurrent: () => boolean;
  currentThread: () => ThreadSnapshot | null;
  commit: (next: ThreadSnapshot | null) => ThreadSnapshot | null;
  onUnauthorized: () => void;
  onRunFinished: (runId: string) => void;
  onCallEnded: (payload: Record<string, unknown>) => void;
}): CallThreadFeed {
  const { botId, callId, client } = options;
  const controller = new AbortController();
  const avatarSource = newLogoAvatarActivitySource();
  let requestEpoch = 0;
  let acceptedEpoch = 0;
  const isCurrent = () => !controller.signal.aborted && options.isCurrent();
  const load = async () => {
    if (!isCurrent()) return null;
    const request = ++requestEpoch;
    const next = await client.threads.get({ botId }, { signal: controller.signal });
    if (!isCurrent()) return null;
    const current = options.currentThread();
    if (request < acceptedEpoch) return current;
    if (current?.threadId === next.threadId && current.cursor > next.cursor) return current;
    acceptedEpoch = request;
    webLogoAvatarActivity.reconcile(next);
    return options.commit(next);
  };
  // The subscription stops retrying on a 401 and a stalled session lookup may never route to
  // sign-in, so the call ends on any refused request. A session that expires mid-stream arrives
  // as an error inside an HTTP 200, which the response hook never sees: recheck it here too.
  const endOnUnauthorized = (error: unknown): never => {
    if (errorStatus(error) === 401 && isCurrent()) {
      recheckSessionOnUnauthorized(401);
      options.onUnauthorized();
    }
    throw error;
  };
  const loadOrEnd = () => load().catch(endOnUnauthorized);
  async function* endOnUnauthorizedEvents(events: AsyncIterable<ProductEvent>) {
    try {
      yield* events;
    } catch (error) {
      endOnUnauthorized(error);
    }
  }
  void runThreadSubscription({
    signal: controller.signal,
    loadInitial: loadOrEnd,
    loadHead: () =>
      client.threads.head({ botId }, { signal: controller.signal }).catch(endOnUnauthorized),
    refresh: loadOrEnd,
    currentSnapshot: options.currentThread,
    subscribe: async (cursor, signal) =>
      endOnUnauthorizedEvents(
        await openLogoAvatarActivityFeed(
          avatarSource,
          options.currentThread(),
          cursor,
          signal,
          () => client.threads.subscribe({ botId, cursor }, { signal }),
        ).catch(endOnUnauthorized),
      ),
    beforeEvent: (event) => webLogoAvatarActivity.apply(avatarSource, event),
    applyEvent: (event) => {
      if (event.runId && isRunTerminalEvent(event)) options.onRunFinished(event.runId);
      if (isThreadSnapshotEvent(event)) {
        options.commit(reduceThreadSnapshot(options.currentThread(), event));
      }
    },
    onEvent: (event) => {
      if (event.type !== "thread.call.ended" || event.payload.callId !== callId) return;
      options.onCallEnded(event.payload);
    },
  });
  return { controller, load: loadOrEnd };
}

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
