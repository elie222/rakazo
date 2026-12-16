import type { HistoryToolStep, MessageBlock } from "@rakazo/contracts";
import {
  callIdFromClientNonce,
  isBackgroundRunTrigger,
  REDACTED_MARKER,
  redactedRanges,
  redactSecrets,
  splitToolHistory,
} from "@rakazo/core";
import type { Prisma, RunLease } from "@rakazo/db";
import {
  appendEventInTransaction,
  assertRunCanWriteHistory,
  changeMessageBlocks,
  createThreadMessageInTransaction,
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
    runLease: { runId, ...lease, ...(requestThreadId ? { requestThreadId } : {}) },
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

/**
 * The ranges of `joined` that secrets cover, also when a secret is split by the blank line a new
 * turn starts with. That line is added only between text with no whitespace on either side, so
 * the text is matched once as written and once without it.
 */
function redactedRangesAcrossTurns(
  texts: string[],
  joined: string,
  secrets: string[],
): Array<[number, number]> {
  const ranges = redactedRanges(joined, secrets);
  const breaks: number[] = [];
  let plain = "";
  let before = "";
  for (const text of texts) {
    const isBreak = text.startsWith("\n\n") && !/^\s/.test(text.slice(2)) && /\S$/.test(before);
    if (isBreak) breaks.push(plain.length);
    plain += isBreak ? text.slice(2) : text;
    before += text;
  }
  if (breaks.length === 0) return ranges;
  const toJoined = (index: number, inclusive: boolean) =>
    index + 2 * breaks.filter((at) => (inclusive ? at <= index : at < index)).length;
  const all = [
    ...ranges,
    ...redactedRanges(plain, secrets).map(([from, to]): [number, number] => [
      toJoined(from, true),
      toJoined(to, false),
    ]),
  ].sort((a, b) => a[0] - b[0]);
  // Overlapping ranges make one, as in `redactedRanges`; ranges that only touch stay apart.
  const merged: Array<[number, number]> = [];
  for (const range of all) {
    const last = merged.at(-1);
    if (last && range[0] < last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([...range]);
  }
  return merged;
}

/**
 * Redacts text blocks as one text, so a secret split across a tool step is hidden in both
 * blocks. The marker goes where the secret starts and the rest of it is dropped from the next block.
 */
function redactAcrossTexts(texts: string[], secrets: string[]): string[] {
  const joined = texts.join("");
  const ranges = redactedRangesAcrossTurns(texts, joined, secrets);
  let blockStart = 0;
  return texts.map((text) => {
    const start = blockStart;
    const end = start + text.length;
    blockStart = end;
    let output = "";
    let offset = start;
    for (const [from, to] of ranges) {
      if (to <= start || from >= end) continue;
      output += joined.slice(offset, Math.max(from, start));
      if (from >= start) output += REDACTED_MARKER;
      offset = Math.min(to, end);
    }
    return output + joined.slice(offset, end);
  });
}

export function redactBlocks(blocks: MessageBlock[], secrets: string[]): MessageBlock[] {
  const texts = redactAcrossTexts(
    blocks.flatMap((block) => (block.kind === "text" ? [block.text] : [])),
    secrets,
  );
  let nextText = 0;
  return blocks.map((block) => {
    if (block.kind === "text") {
      return { kind: "text" as const, text: texts[nextText++] ?? "" };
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
  run: {
    id: string;
    spaceId: string;
    threadId: string;
    botId: string;
    trigger: string;
    userId?: string;
  },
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

export async function persistMessageInTransaction(
  tx: Prisma.TransactionClient,
  run: {
    id: string;
    spaceId: string;
    threadId: string;
    botId: string;
    trigger?: string;
    userId?: string;
  },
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
      ...(blocks.some((block) => block.kind === "tool_question")
        ? {
            ...(run.userId ? { userId: run.userId } : {}),
            ...(run.trigger ? { trigger: run.trigger } : {}),
          }
        : {}),
    },
  });
  return {
    message,
    eventSeq: event.seq,
    firstResponseRunId: event.firstResponse ? run.id : undefined,
  };
}
