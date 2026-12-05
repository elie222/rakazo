import type { HistoryToolStep, MessageBlock, MessageReaction } from "@rakazo/contracts";
import {
  callIdFromClientNonce,
  isBackgroundRunTrigger,
  messageReaction,
  redactSecrets,
  splitToolHistory,
} from "@rakazo/core";
import type { Prisma, RunLease } from "@rakazo/db";
import {
  appendEventInTransaction,
  assertRunCanWriteHistory,
  changeMessageBlocks,
  createThreadMessageInTransaction,
  readMessageBlocks,
  THREAD_LOCK_TRANSACTION_OPTIONS,
  withTransactionRetry,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { redactConnectorPayload } from "../../integrations/connector-safety.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";

/** Deps for one attempt: its run's history writes carry the lease, so a superseded attempt cannot write. */
export function withRunLease(
  deps: ExecutorDeps,
  runId: string,
  lease: RunLease,
  requestThreadId?: string,
): ExecutorDeps {
  return {
    ...deps,
    runLease: { runId, ...lease },
    events: {
      ...deps.events,
      append: (input) => deps.events.append(input.runId === runId ? { lease, ...input } : input),
      pauseRunForInput: (input) =>
        deps.events.pauseRunForInput(
          input.runId === runId && requestThreadId ? { ...input, requestThreadId } : input,
        ),
    },
  };
}

export function runLeaseFor(
  deps: Pick<ExecutorDeps, "runLease">,
  runId: string,
): RunLease | undefined {
  return deps.runLease?.runId === runId ? deps.runLease : undefined;
}

/** Stored call arguments with the run's secrets redacted inside their values, still valid JSON. */
function redactedArguments(json: string, secrets: string[]): string {
  try {
    return JSON.stringify(redactConnectorPayload(JSON.parse(json), secrets));
  } catch {
    return "{}";
  }
}

export function redactBlocks(blocks: MessageBlock[], secrets: string[]): MessageBlock[] {
  return blocks.map((block) => {
    if (block.kind === "text") {
      return {
        kind: "text" as const,
        text: redactSecrets(block.text, secrets),
      };
    }
    if (block.kind === "bot_message_sent" || block.kind === "bot_message_received") {
      return { ...block, text: redactSecrets(block.text, secrets) };
    }
    if (block.kind === "page") return { ...block, title: redactSecrets(block.title, secrets) };
    if (block.kind === "steps") {
      return {
        ...block,
        steps: (block.steps as HistoryToolStep[]).map((step) => ({
          ...step,
          label: redactSecrets(step.label, secrets),
          ...(step.note === undefined ? {} : { note: redactSecrets(step.note, secrets) }),
          // Secrets a later call revealed are redacted from earlier calls' arguments too.
          ...(step.calls
            ? {
                calls: step.calls.map((call) => ({
                  ...call,
                  ...(call.arguments === undefined
                    ? {}
                    : { arguments: redactedArguments(call.arguments, secrets) }),
                  ...(call.result === undefined
                    ? {}
                    : { result: redactSecrets(call.result, secrets) }),
                })),
              }
            : {}),
        })),
      };
    }
    return block;
  });
}

type CommittedRunMessage<T> = {
  message: T;
  eventSeq: number | undefined;
  firstResponseRunId: string | undefined;
};

/**
 * Runs one thread-locked message write with retry on Postgres serialization/deadlock aborts,
 * then notifies realtime listeners once committed.
 */
async function commitAndNotifyRunMessage<T>(
  deps: ExecutorDeps,
  threadId: string,
  write: (tx: Prisma.TransactionClient) => Promise<CommittedRunMessage<T>>,
): Promise<T> {
  // Concurrent runs in one thread contend for its sequence counters; Postgres aborts a
  // deadlock victim, which commits nothing, so retry instead of failing the run.
  const committed = await withTransactionRetry(() =>
    deps.prisma.$transaction(write, THREAD_LOCK_TRANSACTION_OPTIONS),
  );
  if (committed.eventSeq !== undefined) {
    await deps.events
      .notify(threadId, committed.eventSeq, committed.firstResponseRunId)
      .catch((error) => {
        getLogger().error("thread message realtime notification", error);
      });
  }
  return committed.message;
}

export async function publishMessage(
  deps: ExecutorDeps,
  run: { id: string; spaceId: string; threadId: string; botId: string; trigger: string },
  role: "user" | "bot" | "system",
  blocks: MessageBlock[],
  markUnread: boolean | undefined = run.trigger === "bot_message" ? false : undefined,
  clientNonce?: string,
  stoppedHelper?: Extract<MessageBlock, { kind: "subagent" }> & {
    status: "failed";
    result: "stopped";
  },
) {
  if (isBackgroundRunTrigger(run.trigger)) {
    blocks = blocks.filter((block) => block.kind === "ask" || block.kind === "computer");
    if (blocks.length === 0 && !stoppedHelper) return null;
  }
  const lease = runLeaseFor(deps, run.id);
  return commitAndNotifyRunMessage(deps, run.threadId, async (tx) => {
    // Only synthetic terminal helper writes may bypass the cancellation guard.
    // Commit their event and durable message together so cleanup retries are safe.
    let helperEvent: { seq: number } | undefined;
    if (stoppedHelper) {
      const { kind: _kind, ...payload } = stoppedHelper;
      helperEvent = await appendEventInTransaction(tx, {
        spaceId: run.spaceId,
        threadId: run.threadId,
        botId: run.botId,
        runId: run.id,
        type: "thread.subagent",
        payload,
        allowCancelledRun: true,
        lease,
      });
    }
    if (blocks.length === 0 && helperEvent)
      return { message: null, eventSeq: helperEvent.seq, firstResponseRunId: undefined };
    return persistMessageInTransaction(
      tx,
      run,
      role,
      blocks,
      markUnread,
      clientNonce,
      Boolean(stoppedHelper),
      lease,
    );
  });
}

/**
 * Posts `block` on `run`'s thread, or replaces the matching block on the newest bot message
 * already posted by this same run. Acquires the thread row lock before reading so concurrent
 * tool calls in one run serialize instead of posting duplicates.
 */
export async function publishOrReplaceRunBlock(
  deps: ExecutorDeps,
  run: { id: string; spaceId: string; threadId: string; botId: string; trigger: string },
  block: MessageBlock,
  matches: (existing: MessageBlock) => boolean,
  markUnread: boolean | undefined = run.trigger === "bot_message" ? false : undefined,
) {
  if (isBackgroundRunTrigger(run.trigger)) return null;
  const lease = runLeaseFor(deps, run.id);
  return commitAndNotifyRunMessage(deps, run.threadId, async (tx) => {
    // Lock the thread row first (matching clearThread and call-request) so concurrent
    // calls in the same run serialize their find-or-create check.
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${run.threadId} FOR UPDATE`;
    await assertRunCanWriteHistory(tx, run.id, { lease });
    const existing = await tx.message.findMany({
      where: { threadId: run.threadId, runId: run.id, role: "bot" },
      orderBy: { seq: "desc" },
      select: { id: true, blocks: true },
    });
    for (const message of existing) {
      let replaced = false;
      const changed = changeMessageBlocks(message, (entry) => {
        if (!replaced && matches(entry)) {
          replaced = true;
          return block;
        }
        return entry;
      });
      if (!replaced) continue;
      if (!changed) {
        return { message: null, eventSeq: undefined, firstResponseRunId: undefined };
      }
      const updated = await tx.message.update({
        where: { id: message.id },
        data: { blocks: changed.stored },
      });
      const event = await appendEventInTransaction(tx, {
        spaceId: run.spaceId,
        threadId: run.threadId,
        botId: run.botId,
        runId: run.id,
        type: "thread.message.updated",
        lease,
        payload: { messageId: updated.id, role: "bot", blocks: changed.blocks },
      });
      return {
        message: updated,
        eventSeq: event.seq,
        firstResponseRunId: event.firstResponse ? run.id : undefined,
      };
    }
    return persistMessageInTransaction(
      tx,
      run,
      "bot",
      [block],
      markUnread,
      undefined,
      false,
      lease,
    );
  });
}

/**
 * The bot's emoji reaction to the person's message that started the run, stored the way a
 * person's reaction is (an emoji-only reply), so clients show it beneath that message. One per
 * run; a retried call with the same emoji succeeds again. Returns an error for the model, or null.
 */
export async function publishReaction(
  deps: ExecutorDeps,
  run: {
    id: string;
    spaceId: string;
    threadId: string;
    botId: string;
    sourceMessageId: string | null;
  },
  reaction: MessageReaction,
): Promise<string | null> {
  const sourceId = run.sourceMessageId;
  if (!sourceId) return "There is no message from the person in this turn to react to.";
  const lease = runLeaseFor(deps, run.id);
  const blocks: MessageBlock[] = [{ kind: "text", text: reaction }];
  const committed = await withTransactionRetry(() =>
    deps.prisma.$transaction(async (tx) => {
      const source = await tx.message.findFirst({
        where: { id: sourceId, threadId: run.threadId },
        select: { id: true, role: true, blocks: true, replyToMessageId: true },
      });
      const stored = source ? readMessageBlocks(source) : undefined;
      // A reaction to a reaction would show as a bubble, so only a person's own message counts.
      if (
        !source ||
        !stored?.intact ||
        source.role !== "user" ||
        messageReaction({ ...source, blocks: stored.blocks })
      )
        return { error: "Only a message the person wrote can get a reaction." };
      const earlier = await tx.message.findFirst({
        where: { threadId: run.threadId, runId: run.id, replyToMessageId: source.id, role: "bot" },
        select: { id: true, blocks: true, replyToMessageId: true, role: true },
      });
      if (earlier) {
        const same =
          messageReaction({ ...earlier, blocks: readMessageBlocks(earlier).blocks }) === reaction;
        return same ? { eventSeq: null } : { error: "You already reacted to this message." };
      }
      const message = await createThreadMessageInTransaction(tx, {
        threadId: run.threadId,
        role: "bot",
        blocks,
        botId: run.botId,
        runId: run.id,
        replyToMessageId: source.id,
        // A reaction alone does not make the chat unread.
        markUnread: false,
        lease,
      });
      const event = await appendEventInTransaction(tx, {
        spaceId: run.spaceId,
        threadId: run.threadId,
        botId: run.botId,
        type: "thread.message.created",
        runId: run.id,
        lease,
        payload: { messageId: message.id, role: "bot", blocks, replyToMessageId: source.id },
      });
      return { eventSeq: event.seq };
    }, THREAD_LOCK_TRANSACTION_OPTIONS),
  );
  if (committed.error !== undefined) return committed.error;
  if (typeof committed.eventSeq === "number") {
    await deps.events.notify(run.threadId, committed.eventSeq).catch((error) => {
      getLogger().error("thread reaction realtime notification", error);
    });
  }
  return null;
}

export async function persistMessageInTransaction(
  tx: Prisma.TransactionClient,
  run: { id: string; spaceId: string; threadId: string; botId: string },
  role: "user" | "bot" | "system",
  blocks: MessageBlock[],
  markUnread?: boolean,
  clientNonce?: string,
  allowCancelledRun = false,
  lease?: RunLease,
) {
  // Clients get the blocks without the kept calls, in the message and in its event alike.
  const { blocks: shown, toolHistory } = splitToolHistory(blocks);
  blocks = shown;
  const message = await createThreadMessageInTransaction(tx, {
    threadId: run.threadId,
    role,
    blocks,
    toolHistory,
    botId: run.botId,
    runId: run.id,
    markUnread,
    clientNonce,
    allowCancelledRun,
    lease,
  });
  const event = await appendEventInTransaction(tx, {
    spaceId: run.spaceId,
    threadId: run.threadId,
    botId: run.botId,
    type: "thread.message.created",
    runId: run.id,
    allowCancelledRun,
    lease,
    payload: {
      messageId: message.id,
      role,
      blocks,
      callId: callIdFromClientNonce(clientNonce),
    },
  });
  return {
    message,
    eventSeq: event.seq,
    firstResponseRunId: event.firstResponse ? run.id : undefined,
  };
}
