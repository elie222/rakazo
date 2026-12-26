import type { AgentRunRequest, AgentRuntime, JobPublisher } from "@rakazo/adapter-kit";
import { historyCompactJob } from "@rakazo/adapter-kit";
import { blocksToAgentHistoryText, botMessageContext, sliceWellFormed } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { recordUsage, runAsTenant, storedMessageBlocks } from "@rakazo/db";
import { getLogger, unwrapJobPayload } from "@rakazo/logging";
import type {
  ConfiguredMemoryProvider,
  MemoryProviderResolver,
} from "../../memory/memory-provider-factory.js";
import { modelCreditOfferings } from "../../model-credits/offerings.js";
import { resolveDeploymentModel } from "../../models/deployment-model.js";
import { modelBilling } from "../../models/model-secret.js";
import {
  historyCompactionInstructions,
  historyCompactionPrompt,
  MAX_COMPACTED_SUMMARY_CHARS,
  TRUNCATED_TRANSCRIPT_MESSAGE_NOTE,
} from "./history-compaction.prompt.js";
import {
  loadBotNames,
  loadSpacePeople,
  personLineSpeaker,
  UNKNOWN_BOT_SPEAKER,
} from "./history-speakers.js";

export { MAX_COMPACTED_SUMMARY_CHARS } from "./history-compaction.prompt.js";

/**
 * Sentinel for "nothing compacted yet". Message `seq` is 0-based, so an exclusive lower bound of
 * -1 is what includes a thread's very first message in the first compaction batch.
 */
const NOTHING_COMPACTED = -1;

export function shouldEnqueueCompaction(
  nextMessageSeq: number,
  historyCompactedUpToSeq: number | null,
  windowSize: number,
  batchSize: number,
): boolean {
  const compactedUpTo = historyCompactedUpToSeq ?? NOTHING_COMPACTED;
  // Messages occupy seq 0..nextMessageSeq-1, and everything up to and including compactedUpTo is
  // already compacted, so the uncompacted count is (nextMessageSeq - 1) - compactedUpTo.
  return nextMessageSeq - compactedUpTo - 1 >= windowSize + batchSize;
}

export function nextCompactionBatchRange(
  historyCompactedUpToSeq: number | null,
  batchSize: number,
  bounds?: { nextMessageSeq: number; keepRecent: number },
): { fromSeqExclusive: number; take: number } {
  const fromSeqExclusive = historyCompactedUpToSeq ?? NOTHING_COMPACTED;
  if (!bounds || bounds.keepRecent <= 0) {
    return { fromSeqExclusive, take: batchSize };
  }
  const availableBeforeTail = Math.max(
    0,
    bounds.nextMessageSeq - fromSeqExclusive - 1 - bounds.keepRecent,
  );
  return { fromSeqExclusive, take: Math.min(batchSize, availableBeforeTail) };
}

export const COMPACTION_BATCH_SIZE = 50;
export const HISTORY_WINDOW_SIZE = 50;
export const LEGACY_HISTORY_WINDOW_SIZE = 200;
/**
 * Size trigger for tool-heavy threads on the `current` strategy. Each row's `toolHistory`
 * contribution is capped so one oversized tool result cannot trigger compaction alone.
 */
export const COMPACTION_SIZE_TRIGGER_CHARS = 80_000;
const COMPACTION_TOOL_HISTORY_ROW_CAP_CHARS = 20_000;
/** Keep recent turns verbatim when size triggers compaction before the count threshold. */
export const COMPACTION_SIZE_KEEP_RECENT = 20;

type CompactionTrigger =
  | { enqueue: true; reason: "count" }
  | { enqueue: true; reason: "size"; effectiveChars: number }
  | { enqueue: false; effectiveChars?: number };

/**
 * Estimates the stored size of uncompacted messages in `[fromSeqExclusive + 1, toSeqExclusive)`
 * without decrypting hidden tool history. When content encryption is enabled, base64url overhead
 * makes this slightly conservative (triggers slightly earlier), which is acceptable for a budget.
 */
async function uncompactedEffectiveChars(
  prisma: PrismaClient,
  threadId: string,
  fromSeqExclusive: number,
  toSeqExclusive: number,
  toolHistoryRowCapChars = COMPACTION_TOOL_HISTORY_ROW_CAP_CHARS,
): Promise<number> {
  if (toSeqExclusive <= fromSeqExclusive + 1) return 0;
  const [row] = await prisma.$queryRaw<Array<{ effectiveChars: bigint | number | null }>>`
    SELECT COALESCE(
      SUM(
        length("blocks"::text) +
        LEAST(COALESCE(length("toolHistory"), 0), ${toolHistoryRowCapChars})
      ),
      0
    )::bigint AS "effectiveChars"
    FROM "messages"
    WHERE "threadId" = ${threadId}
      AND "seq" > ${fromSeqExclusive}
      AND "seq" < ${toSeqExclusive}
  `;
  return Number(row?.effectiveChars ?? 0);
}

export async function compactionTriggerForThread(
  prisma: PrismaClient,
  thread: { id: string; nextMessageSeq: number; historyCompactedUpToSeq: number | null },
  keepRecent = COMPACTION_SIZE_KEEP_RECENT,
): Promise<CompactionTrigger> {
  if (
    shouldEnqueueCompaction(
      thread.nextMessageSeq,
      thread.historyCompactedUpToSeq,
      HISTORY_WINDOW_SIZE,
      COMPACTION_BATCH_SIZE,
    )
  ) {
    return { enqueue: true, reason: "count" };
  }
  const fromSeqExclusive = thread.historyCompactedUpToSeq ?? NOTHING_COMPACTED;
  const toSeqExclusive = thread.nextMessageSeq - keepRecent;
  if (toSeqExclusive <= fromSeqExclusive + 1) {
    return { enqueue: false };
  }
  const effectiveChars = await uncompactedEffectiveChars(
    prisma,
    thread.id,
    fromSeqExclusive,
    toSeqExclusive,
  );
  if (effectiveChars >= COMPACTION_SIZE_TRIGGER_CHARS) {
    return { enqueue: true, reason: "size", effectiveChars };
  }
  return { enqueue: false, effectiveChars };
}

export type CompactedHistoryMessage = {
  id?: string;
  createdAt?: string;
  seq: number;
  role: "user" | "assistant" | "system";
  content: string;
  /** Set on a message by someone other than this bot or a direct chat's user; see AgentRunRequest.history. */
  speaker?: string;
  segments?: AgentRunRequest["history"][number]["segments"];
  transcript?: string;
  turn?: AgentRunRequest["history"][number]["turn"];
  /** Still waiting for its own run: covered by the summary check, never sent as history. */
  waiting?: boolean;
};

export interface CompactedHistorySelection {
  history: CompactedHistoryMessage[];
  summary: string | null;
  usedLocalSummary: boolean;
}

/**
 * Uses a local summary only when the messages following its cursor are present and contiguous.
 * Otherwise the caller keeps the complete legacy window instead of silently creating a gap. A
 * message still waiting for its own run counts as present but is left out of the history.
 */
export function selectCompactedHistory(options: {
  messages: CompactedHistoryMessage[];
  summary: string | null;
  historyCompactedUpToSeq: number | null;
}): CompactedHistorySelection {
  const loaded = [...options.messages].sort((left, right) => left.seq - right.seq);
  const messages = loaded.filter((message) => !message.waiting);
  const summary = options.summary?.trim() || null;
  const cursor = options.historyCompactedUpToSeq;
  if (!summary || summary.length > MAX_COMPACTED_SUMMARY_CHARS || cursor == null) {
    return { history: messages, summary: null, usedLocalSummary: false };
  }

  const uncompacted = loaded.filter((message) => message.seq > cursor);
  for (let index = 0; index < uncompacted.length; index += 1) {
    if (uncompacted[index]!.seq !== cursor + index + 1) {
      return { history: messages, summary: null, usedLocalSummary: false };
    }
  }

  return {
    history: uncompacted.filter((message) => !message.waiting),
    summary,
    usedLocalSummary: true,
  };
}

export function historyWindowSize(options: {
  semanticMemoryEnabled: boolean;
  compacted: boolean;
  recallSucceeded: boolean;
}): number {
  return options.semanticMemoryEnabled && options.compacted && options.recallSucceeded
    ? HISTORY_WINDOW_SIZE
    : LEGACY_HISTORY_WINDOW_SIZE;
}

/**
 * Upper bound on the transcript handed to the summarizer. A 50-message batch is normally far
 * smaller than this; the cap exists so an unusually large batch can't exceed the summarizer's
 * context window and wedge a thread's compaction permanently (the cursor never advances on
 * failure, so the same batch would be retried forever).
 */
export const MAX_TRANSCRIPT_CHARS = 40_000;

/**
 * Short prompts keep the historical two-minute bound. Larger ones, which a reasoning model often
 * cannot finish in that window, get more time up to a hard cap. The cap bounds one attempt's spend.
 * The attempt cap does not bound a thread: every completed run re-enqueues the job with fresh
 * attempts, so a summarizer that keeps timing out or failing is paid again after each turn.
 */
export const SUMMARIZE_TIMEOUT_MIN_MS = 120_000;
export const SUMMARIZE_TIMEOUT_MAX_MS = 8 * 60_000;
/** Prompts at or below this stay on the short timeout. */
export const SUMMARIZE_TIMEOUT_BASE_CHARS = 8_000;
/**
 * Largest prompt the capped timeout is expected to finish. A normal batch stays under this
 * (transcript cap plus the previous summary). Anything larger is refused before the model is called.
 */
export const MAX_SUMMARIZE_PROMPT_CHARS =
  MAX_TRANSCRIPT_CHARS + MAX_COMPACTED_SUMMARY_CHARS + 8_000;

/**
 * A reply this short to a prompt this long is an acknowledgment or refusal, not a summary. Judged
 * by length because the wording varies by model and language; short chats may summarize briefly.
 */
const MIN_SUMMARY_CHARS = 100;
const MIN_SUMMARY_APPLIES_ABOVE_PROMPT_CHARS = 4_000;

export function summarizeTimeoutMs(promptChars: number): number {
  const chars = Math.max(0, promptChars);
  if (chars <= SUMMARIZE_TIMEOUT_BASE_CHARS) return SUMMARIZE_TIMEOUT_MIN_MS;
  const span = MAX_TRANSCRIPT_CHARS - SUMMARIZE_TIMEOUT_BASE_CHARS;
  const progress = Math.min(1, (chars - SUMMARIZE_TIMEOUT_BASE_CHARS) / span);
  return Math.round(
    SUMMARIZE_TIMEOUT_MIN_MS + progress * (SUMMARIZE_TIMEOUT_MAX_MS - SUMMARIZE_TIMEOUT_MIN_MS),
  );
}

const PERMANENT_COMPACTION_FAILURE = "history.compact failed permanently";

function logHistoryCompactPermanentFailure(
  threadId: string | undefined,
  reason: string,
  error?: unknown,
  extra?: Record<string, unknown>,
): void {
  const bindings: Record<string, unknown> = {
    "history.compact.reason": reason,
    "history.compact.retryable": false,
    ...extra,
  };
  if (threadId) bindings["thread.id"] = threadId;
  if (error !== undefined) {
    getLogger().error(PERMANENT_COMPACTION_FAILURE, error, bindings);
    return;
  }
  getLogger().error(PERMANENT_COMPACTION_FAILURE, bindings);
}

/** Graphile emits this once `history.compact` has used its last attempt. */
export function recordHistoryCompactAttemptsExhausted(
  job: {
    task_identifier: string;
    payload: unknown;
    attempts: number;
    max_attempts: number;
  },
  error: unknown,
): void {
  if (job.task_identifier !== "history.compact") return;
  const unpacked = unwrapJobPayload(job.payload);
  const payload = unpacked.payload;
  const threadId =
    payload !== null &&
    typeof payload === "object" &&
    "threadId" in payload &&
    typeof payload.threadId === "string" &&
    payload.threadId.length > 0
      ? payload.threadId
      : undefined;
  logHistoryCompactPermanentFailure(threadId, "attempts_exhausted", error, {
    "job.attempts": job.attempts,
    "job.max_attempts": job.max_attempts,
  });
}

export interface CompactHistoryDeps {
  prisma: PrismaClient;
  runtime: AgentRuntime;
  jobs: JobPublisher;
  memoryProviders: MemoryProviderResolver;
  deploymentModelKey?: string;
  deploymentModelConfigured?: boolean;
  resolveModel?: (scope: {
    userId: string;
    spaceId: string;
    botId?: string;
  }) => Promise<AgentRunRequest["model"]>;
}

export async function compactHistory(
  deps: CompactHistoryDeps,
  threadId: string,
  requesterId?: string,
  options?: { keepRecent?: number },
): Promise<void> {
  const thread = await deps.prisma.thread.findUniqueOrThrow({ where: { id: threadId } });
  const anchor = thread.sideChatOfMessageId
    ? await deps.prisma.message.findUnique({
        where: { id: thread.sideChatOfMessageId },
        select: { thread: { select: { botId: true, memberBotId: true } } },
      })
    : null;
  const botId =
    thread.botId ?? thread.memberBotId ?? anchor?.thread.botId ?? anchor?.thread.memberBotId;
  if (!botId) return;
  const isPrivateMemberThread = Boolean(thread.memberUserId || thread.memberBotId);
  // The member whose turn asked for the summary pays for it, as for the turn. One who has since
  // left pays nothing: the next member's turn asks again.
  if (
    requesterId &&
    requesterId !== thread.userId &&
    !(await deps.prisma.spaceMember.findUnique({
      where: { spaceId_userId: { spaceId: thread.spaceId, userId: requesterId } },
      select: { id: true },
    }))
  ) {
    return;
  }
  const previousCursor = thread.historyCompactedUpToSeq;
  const previousGeneration = thread.historyCompactionGeneration;
  const previousSummary = thread.historyCompactionSummary?.trim() || null;
  if (thread.nextMessageSeq < (thread.historyCompactionRetryAfterSeq ?? 0)) return;
  const needsLocalBootstrap =
    previousGeneration === 0 && previousCursor !== null && !previousSummary;
  const wasClearedBeforeGenerationTracking = needsLocalBootstrap
    ? Boolean(
        await deps.prisma.event.findFirst({
          where: { threadId, type: "thread.cleared" },
          select: { seq: true },
        }),
      )
    : false;
  if (previousSummary && previousSummary.length > MAX_COMPACTED_SUMMARY_CHARS) {
    logHistoryCompactPermanentFailure(threadId, "existing_summary_too_large");
    return;
  }

  let fromSeqExclusive = previousCursor ?? NOTHING_COMPACTED;
  let batch: Array<{
    id: string;
    seq: number;
    role: string;
    botId?: string | null;
    authorUserId?: string | null;
    blocks: unknown;
  }> = [];
  let bootstrappingLocalSummary = false;
  if (needsLocalBootstrap) {
    if (previousCursor < 0) {
      logHistoryCompactPermanentFailure(threadId, "legacy_cursor_invalid");
      return;
    }
    const bootstrapCandidates = await deps.prisma.message.findMany({
      where: { threadId, seq: { lte: previousCursor } },
      orderBy: { seq: "desc" },
      take: LEGACY_HISTORY_WINDOW_SIZE + 1,
      select: {
        id: true,
        seq: true,
        role: true,
        botId: true,
        authorUserId: true,
        blocks: true,
      },
    });
    batch = bootstrapCandidates.reverse();
    if (batch.length > 0) {
      const firstSeq = batch[0]!.seq;
      if (batch.length > LEGACY_HISTORY_WINDOW_SIZE) {
        logHistoryCompactPermanentFailure(threadId, "legacy_coverage_too_large");
        return;
      }
      if (
        batch[batch.length - 1]!.seq !== previousCursor ||
        batch.some((message, index) => message.seq !== firstSeq + index) ||
        (!wasClearedBeforeGenerationTracking && firstSeq !== 0)
      ) {
        logHistoryCompactPermanentFailure(threadId, "legacy_coverage_gap");
        return;
      }
      fromSeqExclusive = previousCursor;
      bootstrappingLocalSummary = true;
    }
  }

  if (!bootstrappingLocalSummary) {
    const range = nextCompactionBatchRange(
      previousCursor,
      COMPACTION_BATCH_SIZE,
      options?.keepRecent !== undefined
        ? { nextMessageSeq: thread.nextMessageSeq, keepRecent: options.keepRecent }
        : undefined,
    );
    if (range.take === 0) return;
    fromSeqExclusive = range.fromSeqExclusive;
    batch = await deps.prisma.message.findMany({
      where: { threadId, seq: { gt: range.fromSeqExclusive } },
      orderBy: { seq: "asc" },
      take: range.take,
      select: {
        id: true,
        seq: true,
        role: true,
        botId: true,
        authorUserId: true,
        blocks: true,
      },
    });
    if (batch.some((message, index) => message.seq !== fromSeqExclusive + index + 1)) {
      logHistoryCompactPermanentFailure(threadId, "message_coverage_gap");
      return;
    }
  }
  if (batch.length === 0) return;

  // The summarizer reads who said what, labelled the way a run's history is: each person as "User"
  // (by name only in a space several people share) and each bot by its current name, including a
  // bot that has since been archived or that relayed a message here.
  const authorBotId = (message: (typeof batch)[number]) =>
    message.role === "bot"
      ? (message.botId ?? botId)
      : message.role === "user"
        ? botMessageContext(storedMessageBlocks(message))?.fromBotId
        : undefined;
  const [botNames, people] = await Promise.all([
    loadBotNames(deps.prisma, thread.spaceId, [
      ...new Set(batch.flatMap((message) => authorBotId(message) ?? [])),
    ]),
    deps.prisma.spaceMember
      .count({ where: { spaceId: thread.spaceId } })
      .then((count) => loadSpacePeople(deps.prisma, count, thread.userId, batch)),
  ]);
  const speaker = (message: (typeof batch)[number]) => {
    const botId = authorBotId(message);
    if (botId) return botNames.get(botId) ?? UNKNOWN_BOT_SPEAKER;
    return message.role === "user" ? personLineSpeaker(people, message) : message.role;
  };
  const transcriptParts = batch.map(
    (message) => `${speaker(message)}: ${blocksToAgentHistoryText(storedMessageBlocks(message))}`,
  );
  let transcript = transcriptParts.join("\n\n");
  if (transcript.length > MAX_TRANSCRIPT_CHARS) {
    if (bootstrappingLocalSummary) {
      logHistoryCompactPermanentFailure(threadId, "legacy_transcript_too_large");
      return;
    }
    const fittingParts: string[] = [];
    let transcriptLength = 0;
    for (const part of transcriptParts) {
      const separatorLength = fittingParts.length === 0 ? 0 : 2;
      if (transcriptLength + separatorLength + part.length > MAX_TRANSCRIPT_CHARS) break;
      fittingParts.push(part);
      transcriptLength += separatorLength + part.length;
    }
    if (fittingParts.length === 0) {
      const oversized = transcriptParts[0]!;
      const marker = `\n\n${TRUNCATED_TRANSCRIPT_MESSAGE_NOTE}`;
      const transcriptBudget = Math.min(
        MAX_TRANSCRIPT_CHARS,
        MAX_SUMMARIZE_PROMPT_CHARS - historyCompactionPrompt(previousSummary, "").length,
      );
      const prefixBudget = transcriptBudget - marker.length;
      if (prefixBudget > 0) {
        batch = batch.slice(0, 1);
        transcript = `${sliceWellFormed(oversized, prefixBudget)}${marker}`;
        getLogger().warn("history.compact truncated oversized message", {
          "thread.id": threadId,
          "history.compact.message_seq": batch[0]!.seq,
          "history.compact.message_chars": oversized.length,
          "history.compact.max_transcript_chars": transcriptBudget,
        });
      }
    } else {
      batch = batch.slice(0, fittingParts.length);
      transcript = fittingParts.join("\n\n");
    }
  }
  const prompt = historyCompactionPrompt(previousSummary, transcript);
  if (prompt.length > MAX_SUMMARIZE_PROMPT_CHARS) {
    logHistoryCompactPermanentFailure(threadId, "prompt_exceeds_timeout_budget", undefined, {
      "history.compact.prompt_chars": prompt.length,
    });
    return;
  }

  // Match normal run model selection when the executor provides its resolver, including the
  // thread owner's encrypted credential. Direct callers retain the deployment fallback below.
  // "scripted" means nothing at all is configured: ScriptedAgentRuntime answers by echoing canned
  // text keyed off the prompt, so summarizing with it would save nonsense to external memory and
  // advance the cursor past messages that are then lost from both stores. Skip instead.
  const deploymentFallback = resolveDeploymentModel();
  // Departure hands a shared thread to the Space's owner, so this is always a member.
  const { spaceId } = thread;
  const userId = requesterId ?? thread.userId;
  const resolveModel = deps.resolveModel;
  if (modelCreditOfferings() && !resolveModel)
    throw new Error("Approved model summaries require the metered model resolver");
  const model = resolveModel
    ? // Their credentials are only readable as them.
      await runAsTenant({ spaceId, userId }, () => resolveModel({ userId, spaceId, botId }))
    : deps.deploymentModelConfigured
      ? {
          // Provider must come from the same resolver as the key, not a hardcoded one.
          provider: deploymentFallback.provider,
          id: deploymentFallback.model,
          apiKey: deps.deploymentModelKey,
          billing: modelBilling({}),
        }
      : await (async () => {
          const settings = await deps.prisma.deploymentSettings.findUnique({
            where: { id: "default" },
          });
          return {
            provider: settings?.defaultModelProvider ?? "scripted",
            id: settings?.defaultModelId ?? "scripted",
            apiKey: undefined,
            billing: modelBilling({}),
          };
        })();
  if (!deps.runtime.describe().capabilities.compaction || model.provider === "scripted") {
    getLogger().info(`history.compact skipped for thread ${threadId}: no usable summarizer model`);
    return;
  }

  let summary = "";
  let runtimeReportedFailure = false;
  for await (const event of deps.runtime.run(
    {
      botId,
      threadId,
      runId: `compact:${threadId}:${fromSeqExclusive}`,
      usageOperationKind: "compaction",
      onUsage: async (event) => {
        await recordUsage(deps.prisma, event, {
          spaceId: thread.spaceId,
          userId,
          botId,
          operationId: `compact:${threadId}:${fromSeqExclusive}`,
          operationKind: "compaction",
        });
      },
      prompt,
      instructions: historyCompactionInstructions(),
      history: [],
      tools: [],
      model,
      // An empty summarizer response must reach the retry guard below, not become Pi's
      // user-facing fallback text and advance the cursor without preserving any history.
      allowSilentEmpty: true,
    },
    {
      operationId: `compact:${threadId}`,
      traceId: `compact:${threadId}`,
      spaceId: thread.spaceId,
      userId,
      signal: AbortSignal.timeout(summarizeTimeoutMs(prompt.length)),
    },
  )) {
    if (event.type === "usage" && !event.accounted) {
      await recordUsage(deps.prisma, event, {
        spaceId: thread.spaceId,
        userId,
        botId,
        operationId: `compact:${threadId}:${fromSeqExclusive}`,
        operationKind: "compaction",
      });
    }
    if (event.type === "text" && /^(?:I hit a problem:|Unknown model )/i.test(event.text.trim())) {
      runtimeReportedFailure = true;
    }
    if (event.type === "done" && event.text) {
      const text = event.text.trim();
      if (/^(?:I hit a problem:|Unknown model )/i.test(text)) runtimeReportedFailure = true;
      else summary = text;
    }
  }
  if (runtimeReportedFailure) {
    throw new Error(`history.compact summarizer failed for thread ${threadId}`);
  }
  if (!summary) {
    throw new Error(`history.compact summarizer returned no summary for thread ${threadId}`);
  }
  if (
    prompt.length > MIN_SUMMARY_APPLIES_ABOVE_PROMPT_CHARS &&
    summary.length < MIN_SUMMARY_CHARS
  ) {
    getLogger().warn("history.compact summary rejected", {
      "thread.id": threadId,
      "history.compact.reason": "summary_too_short",
      "history.compact.summary_chars": summary.length,
      "history.compact.prompt_chars": prompt.length,
    });
    throw new Error(
      `history.compact summarizer returned an implausibly short summary for thread ${threadId}`,
    );
  }
  if (summary.length > MAX_COMPACTED_SUMMARY_CHARS) {
    const [deferred] = await deps.prisma.$queryRaw<
      Array<{ historyCompactionRetryAfterSeq: number }>
    >`
      UPDATE "threads"
      SET "historyCompactionRetryAfterSeq" = "nextMessageSeq" + ${COMPACTION_BATCH_SIZE}
      WHERE "id" = ${threadId}
        AND "historyCompactedUpToSeq" IS NOT DISTINCT FROM ${previousCursor}
        AND "historyCompactionGeneration" = ${previousGeneration}
      RETURNING "historyCompactionRetryAfterSeq"
    `;
    if (deferred) {
      getLogger().warn("history.compact summary too large; retry scheduled", {
        "thread.id": threadId,
        "history.compact.summary_chars": summary.length,
        "history.compact.retry_after_seq": deferred.historyCompactionRetryAfterSeq,
      });
    }
    return;
  }

  const lastSeq = batch[batch.length - 1]!.seq;
  const advanced = await deps.prisma.thread.updateMany({
    where: {
      id: threadId,
      historyCompactedUpToSeq: previousCursor,
      historyCompactionGeneration: previousGeneration,
    },
    data: {
      historyCompactedUpToSeq: lastSeq,
      historyCompactionSummary: summary,
      historyCompactionRetryAfterSeq: null,
    },
  });
  if (advanced.count === 0) return;

  // Local compaction is first-party behavior and must not depend on an optional external store.
  // Private member chats never write summaries to Space-owned external semantic memory.
  // Saving only after the compare-and-set also prevents losing workers from creating duplicates.
  let semanticMemory: ConfiguredMemoryProvider | null = null;
  if (!isPrivateMemberThread) {
    try {
      semanticMemory = await deps.memoryProviders.resolve(thread.spaceId);
    } catch (error) {
      getLogger().error("Failed to load semantic memory provider for history compaction", error);
    }
  }
  let externalSaveAttempted = false;
  const memoryContext = {
    operationId: `history-compact:${threadId}`,
    traceId: `history-compact:${threadId}`,
    spaceId: thread.spaceId,
    userId,
    botId,
    signal: new AbortController().signal,
  };
  if (semanticMemory && !semanticMemory.provider.conversationStorage) {
    externalSaveAttempted = true;
    try {
      const result = await semanticMemory.provider.save(
        {
          content: summary,
          scope: "isolated",
          botId,
          source: { kind: "history", generation: previousGeneration },
        },
        memoryContext,
      );
      if (!result.ok) {
        getLogger().error(`Failed to save compacted semantic memory: ${result.error}`);
      }
    } catch (error) {
      getLogger().error("Failed to save compacted memory", error);
    }
  }

  const latest = await deps.prisma.thread.findUniqueOrThrow({
    where: { id: threadId },
    select: {
      nextMessageSeq: true,
      historyCompactedUpToSeq: true,
      historyCompactionGeneration: true,
    },
  });

  // A clear can commit and purge while the network save above is still in flight. Purge the old
  // generation again so that the late save cannot leave cleared conversation data behind.
  if (
    externalSaveAttempted &&
    semanticMemory &&
    latest.historyCompactionGeneration !== previousGeneration
  ) {
    try {
      const removed = await semanticMemory.provider.purgeHistory(
        { botId, threadId, generations: [previousGeneration] },
        memoryContext,
      );
      if (!removed.ok) {
        getLogger().error(
          `history.compact could not purge stale semantic memory: ${removed.error}`,
        );
      }
    } catch (error) {
      getLogger().error("history.compact could not purge stale semantic memory", error);
    }
  }

  // Drain a pre-existing backlog at queue speed rather than one batch per completed run, which
  // for a thread that accumulated thousands of messages before semantic memory was enabled would
  // otherwise leave most of that history in neither the verbatim window nor the external store.
  const keepRecent = options?.keepRecent ?? COMPACTION_SIZE_KEEP_RECENT;
  const trigger = await compactionTriggerForThread(
    deps.prisma,
    {
      id: threadId,
      nextMessageSeq: latest.nextMessageSeq,
      historyCompactedUpToSeq: latest.historyCompactedUpToSeq,
    },
    keepRecent,
  );
  if (trigger.enqueue) {
    await deps.jobs.enqueue(
      historyCompactJob(threadId, requesterId, trigger.reason === "size" ? keepRecent : undefined),
    );
  }
}
