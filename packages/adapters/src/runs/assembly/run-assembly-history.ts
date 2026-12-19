import type { SemanticMemoryResult } from "@rakazo/adapter-kit";
import { isModelImageBlock } from "@rakazo/contracts";
import {
  botMessageAllowsSilence,
  expandSkillReferencesInPrompt,
  sliceWellFormed,
  userTurnMessageForRun,
} from "@rakazo/core";
import {
  isPartialReplyClientNonce,
  loadCurrentRunImageMessages,
  loadRunHistoryMessages,
  storedMessageBlocks,
} from "@rakazo/db";
import { loadAgentMemory } from "../../memory/memory-context.js";
import { latestEndedDate } from "../../memory/memory-expiry.js";
import { reportRecallFailure } from "../../memory/memory-failures.js";
import { runRecallQuery } from "../../memory/recall-query.js";
import { PARTIAL_REPLY_NOTE } from "../../messaging/automated-messages.prompt.js";
import {
  historyWindowSize,
  selectCompactedHistory,
} from "../../runtime/context/history-compaction.js";
import { MAX_RECALLED_MEMORIES } from "../../runtime/context/history-compaction.prompt.js";
import {
  historySpeaker,
  loadSpacePeople,
  loadThreadSpeakers,
  neutralizeSpeakerLabels,
} from "../../runtime/context/history-speakers.js";
import { loadAgentScratchpadContext } from "../../runtime/context/scratchpad-context.js";
import { mapTurnTranscript } from "../../runtime/pi/pi-runtime-transcript.js";
import { loadAgentTicketContext } from "../../tasks/ticket-context.js";
import type { RunHold } from "../lifecycle/run-attempt.js";
import { loadCurrentTurnImages } from "../turn/run-turn-images.js";
import {
  messageToAgentHistorySegments,
  messageToAgentHistoryText,
  messageTranscript,
} from "./reply-context.js";
import type { ConnectedRun, RunRecords } from "./run-assembly-records.js";
import { threadContextForRun } from "./run-instructions.prompt.js";
import { DELEGATED_EMPTY_NOTICE, runAllowsSilentEmpty } from "./run-replies.prompt.js";

const ROUTINE_REPLAY_MESSAGE_MAX_CHARS = 2_000;
const ROUTINE_RECENT_HISTORY_MAX_CHARS = 16_000;

function clipRoutineReplay(text: string): string {
  const marker = "\n[clipped]";
  if (text.length <= ROUTINE_REPLAY_MESSAGE_MAX_CHARS) return text;
  return sliceWellFormed(text, ROUTINE_REPLAY_MESSAGE_MAX_CHARS - marker.length) + marker;
}

export async function readThreadHistory(hold: RunHold, parts: { records: RunRecords }) {
  const { deps, run } = hold;
  const { bot, historyReach, messages, nonOwnerChatRun, replaysToolHistory, thread } =
    parts.records;
  // Compaction can advance while the routine's history and thread records are loading.
  const cursor =
    run.trigger === "routine" && messages.length > 0
      ? (
          await deps.prisma.thread.findUniqueOrThrow({
            where: { id: thread.id },
            select: { historyCompactedUpToSeq: true },
          })
        ).historyCompactedUpToSeq
      : null;
  const readable =
    cursor == null ? [...messages] : messages.filter((message) => message.seq > cursor);
  if (
    thread.sideChatOfMessageId &&
    historyReach === "all" &&
    !nonOwnerChatRun &&
    !thread.historyCompactionSummary
  ) {
    const anchor = await deps.prisma.message.findUniqueOrThrow({
      where: { id: thread.sideChatOfMessageId },
      select: { threadId: true, seq: true },
    });
    const parent = await loadRunHistoryMessages(
      deps.prisma,
      { ...run, threadId: anchor.threadId },
      40,
      undefined,
      undefined,
      { throughSeq: anchor.seq, includeToolHistory: false },
    );
    // Keep inherited context before the side thread's own zero-based sequence.
    for (const message of parent) {
      if (
        message.role === "system" ||
        storedMessageBlocks(message).some(
          (block) =>
            block.kind === "app_connect" &&
            block.requestedByUserId &&
            block.requestedByUserId !== run.userId,
        )
      )
        continue;
      readable.push({ ...message, seq: message.seq - anchor.seq - 1 });
    }
  }
  const boundedReplay = historyReach === "recent";
  // Group threads and spaces several people share: who wrote each message, so the model can
  // tell the bots and the people apart. A personal space's direct chat stays plain turns.
  const people = await loadSpacePeople(
    deps.prisma,
    thread.space?.memberships.length ?? 0,
    run.userId,
    readable,
  );
  const speakers = await loadThreadSpeakers(
    deps.prisma,
    thread,
    { spaceId: run.spaceId, bot },
    readable,
    people,
  );
  const threadContext = threadContextForRun(
    run.trigger,
    {
      messages: [...readable].reverse().map((m) => {
        const speaker = historySpeaker(speakers, m);
        // In a group, turns from several speakers are joined, so no line may pose as a label.
        const neutral = (value: string) => (speakers ? neutralizeSpeakerLabels(value) : value);
        const text = neutral(messageToAgentHistoryText(m));
        const partial = isPartialReplyClientNonce(m.clientNonce);
        const content = partial ? `${text}\n\n${PARTIAL_REPLY_NOTE}` : text;
        // Runs for someone other than the owner replay replies as everyone saw them.
        const segments =
          m.role === "user" || m.role === "system" || speaker || !replaysToolHistory
            ? undefined
            : messageToAgentHistorySegments(m)?.map((segment) =>
                "text" in segment
                  ? { text: neutral(segment.text) }
                  : {
                      steps: segment.steps.map((step) => ({
                        ...step,
                        ...(step.note ? { note: neutral(step.note) } : {}),
                        ...(step.calls
                          ? {
                              calls: step.calls.map((call) =>
                                call.result ? { ...call, result: neutral(call.result) } : call,
                              ),
                            }
                          : {}),
                      })),
                    },
              );
        // The turn exactly as this bot's model was sent it, so the next request extends it. In a
        // group, what tools returned and the bot wrote may not pose as a speaker either.
        const stored =
          m.role === "bot" && !speaker && replaysToolHistory && !partial
            ? messageTranscript(m)
            : undefined;
        const transcript =
          stored && speakers
            ? mapTurnTranscript(stored, (value, kind) =>
                kind === "result" || kind === "reply" ? neutral(value) : value,
              )
            : stored;
        return {
          id: m.id,
          createdAt: m.createdAt?.toISOString(),
          seq: m.seq,
          role: (m.role === "user" ? "user" : m.role === "system" ? "system" : "assistant") as
            | "user"
            | "assistant"
            | "system",
          ...(speaker ? { speaker } : {}),
          waiting: m.steeringMessages.length > 0,
          content: boundedReplay ? clipRoutineReplay(content) : content,
          ...(segments
            ? { segments: partial ? [...segments, { text: PARTIAL_REPLY_NOTE }] : segments }
            : {}),
          ...(transcript ? { transcript } : {}),
        };
      }),
      summary: thread.historyCompactionSummary,
      historyCompactedUpToSeq: thread.historyCompactedUpToSeq,
    },
    nonOwnerChatRun,
    run.sourceMessageId,
    historyReach,
  );
  const compactedHistory = selectCompactedHistory({
    messages: threadContext.messages,
    summary: threadContext.summary,
    historyCompactedUpToSeq: threadContext.historyCompactedUpToSeq,
  });
  if (boundedReplay) {
    const earlierIds = new Set(
      readable.filter((message) => message.earlierRoutineResult).map((message) => message.id),
    );
    let remaining = ROUTINE_RECENT_HISTORY_MAX_CHARS;
    compactedHistory.history = compactedHistory.history
      .toReversed()
      // Keep recent owner decisions even when scheduled reports fill the budget.
      .sort((left, right) => Number(right.role === "user") - Number(left.role === "user"))
      .filter((message) => {
        if (message.id && earlierIds.has(message.id)) return true;
        if (message.content.length > remaining) return false;
        remaining -= message.content.length;
        return true;
      })
      .sort((left, right) => left.seq - right.seq);
  }
  return { people, speakers, threadContext, compactedHistory };
}

export type ThreadHistory = Awaited<ReturnType<typeof readThreadHistory>>;

export async function loadTurnContext(
  hold: RunHold,
  parts: { records: RunRecords; connected: ConnectedRun; thread: ThreadHistory },
) {
  const { deps, run, runId } = hold;
  const {
    bot,
    messages,
    messagingChannelRun,
    nonOwnerChatRun,
    ownerComputerRoutine,
    peerMessage,
    routineInstructions,
    task,
    thread,
    ticketBoardEnabled,
  } = parts.records;
  // Memory, the scratchpad and tickets hold text other runs and members wrote, which a routine
  // with its owner's computer never reads.
  const savedContextHidden = nonOwnerChatRun || ownerComputerRoutine;
  // Expand only the saved instructions. A watch's event data cannot select skills.
  const routinePrompt = task.routinePromptSnapshot
    ? task.prompt
    : routineInstructions !== undefined && !savedContextHidden
      ? expandSkillReferencesInPrompt(routineInstructions, parts.records.agentSkills) +
        task.prompt.slice(routineInstructions.length)
      : undefined;
  const { context, discoveredPromise, memoryScope, semanticMemory } = parts.connected;
  const { compactedHistory, threadContext } = parts.thread;
  let history = compactedHistory.history.map(
    ({ id, role, content, createdAt, speaker, segments, transcript }) => ({
      id,
      createdAt,
      role,
      content,
      ...(speaker ? { speaker } : {}),
      ...(segments ? { segments } : {}),
      ...(transcript ? { transcript } : {}),
    }),
  );
  const historyMessages = messages
    .filter((message) => message.steeringMessages.length === 0)
    .map((message) => ({
      id: message.id,
      role: message.role,
      runId: message.runId,
      createdAt: message.createdAt,
      blocks: storedMessageBlocks(message),
    }));
  const currentTurnMessage = userTurnMessageForRun(
    run.trigger,
    runId,
    historyMessages,
    run.sourceMessageId,
  );
  const turnBlocks = currentTurnMessage?.blocks;
  // A run owns its source message and steering bound to it, including waiting-input
  // replies. message.runId alone is display linkage: a send during background work
  // points at that run but waits for its continuation. Read independently of history.
  const currentRunImageMessages = await loadCurrentRunImageMessages(deps.prisma, {
    id: runId,
    threadId: thread.id,
    botId: run.botId,
    trigger: run.trigger,
    sourceMessageId: run.sourceMessageId,
  });
  // The content extension decrypts imageHandling after filtering on plain kind.
  const confirmedRunImages = currentRunImageMessages.flatMap((message) =>
    storedMessageBlocks(message).filter(
      (block) => isModelImageBlock(block) && block.imageHandling === "confirm",
    ),
  );
  const currentRunRequiresImageInput = confirmedRunImages.length > 0;
  // The send decided whether the message named this member; one it named nobody for
  // reached every member, and each may end its turn without a reply.
  const groupReplyOptional =
    Boolean(parts.records.conversationThread.groupId) &&
    run.trigger === "user" &&
    run.groupReplyOptional;
  const allowSilentPeerMessage = botMessageAllowsSilence(
    peerMessage?.intent,
    peerMessage?.repliesToRequest,
  );
  const allowSilentEmptyRun =
    allowSilentPeerMessage ||
    messagingChannelRun ||
    runAllowsSilentEmpty(run.trigger) ||
    (Boolean(parts.records.conversationThread.groupId) && run.trigger === "follow_up");
  const emptyResponseText = peerMessage
    ? peerMessage.intent === "result" ||
      peerMessage.intent === "status" ||
      peerMessage.intent === "question" ||
      peerMessage.repliesToRequest
      ? `Update from ${peerMessage.fromBotName}: ${peerMessage.text}`
      : DELEGATED_EMPTY_NOTICE
    : undefined;
  const capabilities = semanticMemory?.describe().capabilities;
  const recallsEachRun = capabilities?.recallEachRun === true;
  const compacted = thread.historyCompactedUpToSeq != null;
  const recallPromise =
    threadContext.includeSemanticRecall &&
    !ownerComputerRoutine &&
    semanticMemory &&
    memoryScope &&
    capabilities?.recallOnRequestOnly !== true &&
    (compacted || recallsEachRun)
      ? semanticMemory.recall(
          {
            query: runRecallQuery({
              trigger: run.trigger,
              taskPrompt: task.prompt,
              peerMessageText: peerMessage?.text,
            }),
            includeExternal: false,
            scope: memoryScope,
            botId: bot.id,
            ...(compacted ? { historyGeneration: thread.historyCompactionGeneration } : {}),
            limit: MAX_RECALLED_MEMORIES,
          },
          context,
        )
      : Promise.resolve(null);
  const [discovered, currentTurnImages, memoryResult, scratchpadContext, ticketContext, recalled] =
    await Promise.all([
      discoveredPromise,
      loadCurrentTurnImages(deps, turnBlocks, context),
      savedContextHidden
        ? Promise.resolve({ documents: [] })
        : loadAgentMemory(deps.memory, bot.id, context, {
            today: latestEndedDate(deps.now?.() ?? new Date()),
            memberUserId: parts.records.privateMemberUserId,
          }),
      savedContextHidden
        ? Promise.resolve("")
        : loadAgentScratchpadContext(deps, {
            spaceId: run.spaceId,
            botId: bot.id,
            memberUserId: parts.records.privateMemberUserId,
          }),
      savedContextHidden || !ticketBoardEnabled
        ? Promise.resolve(undefined)
        : loadAgentTicketContext(deps, {
            spaceId: run.spaceId,
            text: routinePrompt ?? task.prompt,
          }),
      recallPromise,
    ]);
  const semanticMemoryEnabled = Boolean(semanticMemory) && !savedContextHidden;
  let recalledMemories: SemanticMemoryResult[] = [];
  let recallSucceeded = false;
  if (recalled) {
    if (recalled.ok) {
      const stored = recalled.value.filter((memory) => !memory.external);
      recallSucceeded = stored.length > 0;
      // Provider extraction and recall return derived knowledge, even when the original
      // conversation was this bot's own. Storage cannot promote it to owner authority.
      recalledMemories = stored;
    } else {
      reportRecallFailure(recalled);
    }
  }
  if (!compactedHistory.usedLocalSummary) {
    history = history.slice(
      -historyWindowSize({
        semanticMemoryEnabled: semanticMemoryEnabled && !thread.historyCompactionSummary,
        compacted,
        recallSucceeded,
      }),
    );
  }
  return {
    history,
    historyMessages,
    currentTurnMessage,
    turnBlocks,
    currentRunRequiresImageInput,
    groupReplyOptional,
    allowSilentEmptyRun,
    emptyResponseText,
    discovered,
    currentTurnImages,
    memoryDocuments: memoryResult.documents,
    nativeMemoryEnabled: !savedContextHidden,
    scratchpadContext,
    ticketContext,
    routinePrompt,
    semanticMemoryEnabled,
    recalledMemories,
  };
}

export type TurnContext = Awaited<ReturnType<typeof loadTurnContext>>;
