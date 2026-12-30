import type { AgentRunRequest, SemanticMemoryResult } from "@rakazo/adapter-kit";
import { isModelImageBlock } from "@rakazo/contracts";
import {
  botMessageAllowsSilence,
  expandSkillReferencesInPrompt,
  isApprovalAskBlock,
  isCallClientNonce,
  sliceWellFormed,
  userTurnMessageForRun,
} from "@rakazo/core";
import {
  isPartialReplyClientNonce,
  loadCurrentRunImageMessages,
  loadRunHistoryMessages,
  readMessageBlocks,
  storedMessageBlocks,
} from "@rakazo/db";
import { liveMemory, ownerMemoryTurn } from "../../memory/live-memory.js";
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
import { sentCardsNote } from "../../runtime/context/history-replay.prompt.js";
import {
  historySpeaker,
  loadSpacePeople,
  loadThreadSpeakers,
  neutralizeSpeakerLabels,
  personSpeaker,
} from "../../runtime/context/history-speakers.js";
import { loadAgentScratchpadContext } from "../../runtime/context/scratchpad-context.js";
import { mapTurnTranscript } from "../../runtime/pi/pi-runtime-transcript.js";
import type { RunHold } from "../lifecycle/run-attempt.js";
import { isUserProgressClientNonce } from "../lifecycle/user-progress.js";
import { loadCurrentTurnImages } from "../turn/run-turn-images.js";
import type { AssemblyTiming } from "./assembly-timing.js";
import { messageReplay, messageToAgentHistoryText } from "./reply-context.js";
import type { ConnectedRun, RunRecords } from "./run-assembly-records.js";
import { threadContextForRun } from "./run-instructions.prompt.js";
import { DELEGATED_EMPTY_NOTICE, runAllowsSilentEmpty } from "./run-replies.prompt.js";

const ROUTINE_REPLAY_MESSAGE_MAX_CHARS = 2_000;
const ROUTINE_RECENT_HISTORY_MAX_CHARS = 16_000;

export async function loadRunHistoryWindow(
  prisma: RunHold["deps"]["prisma"],
  run: Parameters<typeof loadRunHistoryMessages>[1] & { sourceMessageId: string | null },
  options: {
    limit: number;
    groupTurn?: Parameters<typeof loadRunHistoryMessages>[3];
    routine?: Parameters<typeof loadRunHistoryMessages>[4];
    includeToolHistory: boolean;
    compactedCursor?: number;
  },
) {
  const { limit, groupTurn, routine, includeToolHistory, compactedCursor } = options;
  const load = (afterSeq?: number) =>
    loadRunHistoryMessages(prisma, run, limit, groupTurn, routine, {
      includeToolHistory,
      afterSeq,
    });
  const messages = await load(compactedCursor);
  if (compactedCursor === undefined) return { messages, excludedExternalChatCount: 0 };

  const fullWindow = messages.length === limit;
  const sourceAvailable =
    fullWindow ||
    !run.sourceMessageId ||
    messages.some((message) => message.id === run.sourceMessageId);
  const newestSeq = messages[0]?.seq ?? compactedCursor;
  const missingCount = newestSeq - compactedCursor - messages.length;
  const excludedExternalChatCount =
    sourceAvailable && missingCount > 0
      ? await prisma.message.count({
          where: {
            threadId: run.threadId,
            externalChat: true,
            seq: { gt: compactedCursor, lt: newestSeq },
          },
        })
      : 0;
  if (fullWindow || (sourceAvailable && missingCount === excludedExternalChatCount))
    return { messages, excludedExternalChatCount };
  return { messages: await load(), excludedExternalChatCount: 0 };
}

function clipRoutineReplay(text: string): string {
  const marker = "\n[clipped]";
  if (text.length <= ROUTINE_REPLAY_MESSAGE_MAX_CHARS) return text;
  return sliceWellFormed(text, ROUTINE_REPLAY_MESSAGE_MAX_CHARS - marker.length) + marker;
}

/** Only standalone messages from the run can accompany its saved reply. */
function historyTurn(
  message: Awaited<ReturnType<typeof loadRunHistoryWindow>>["messages"][number],
  content: string,
  transcript?: string,
): { turn?: AgentRunRequest["history"][number]["turn"]; notice?: string } {
  const { runId, clientNonce } = message;
  if (!runId) return {};
  if (transcript) return { turn: { runId, kind: "reply" } };
  const { blocks, intact } = readMessageBlocks(message);
  if (!intact) return {};
  const outbound = { runId, kind: "outbound" } as const;
  // Keep card metadata out of the examples of what the bot wrote.
  const notice = sentCardsNote(blocks);
  if (notice) return { turn: outbound, notice };
  if (blocks.length !== 1) return {};
  const block = blocks[0]!;
  if (block.kind === "bot_message_sent") return { turn: outbound };
  // A display-only card contributes no message to the model. Steps can still
  // carry structured calls even without text.
  if (block.kind !== "steps" && !content.trim()) return { turn: outbound };
  if (block.kind === "ask" && block.status === "answered" && block.settingsUpdate)
    return { turn: outbound };
  if (block.kind === "text" && isUserProgressClientNonce(clientNonce))
    return { turn: { runId, kind: "progress" } };
  if (block.kind === "ask" && block.status === "answered" && isApprovalAskBlock(block))
    return { turn: { runId, kind: "approval" } };
  return {};
}

export async function readThreadHistory(hold: RunHold, parts: { records: RunRecords }) {
  const { deps, run } = hold;
  const {
    bot,
    contextStrategy,
    conversationRun,
    conversationThread,
    historyReach,
    nonOwnerChatRun,
    replaysToolHistory,
    thread,
  } = parts.records;
  const { messages, excludedExternalChatCount } = await parts.records.historyWindow;
  const searchThread = conversationThread ?? thread;
  const historySearchBeforeSeq =
    contextStrategy !== "current" && conversationRun?.sourceMessageId
      ? (messages.find((message) => message.id === conversationRun.sourceMessageId)?.seq ??
        (
          await deps.prisma.message.findUnique({
            where: { id: conversationRun.sourceMessageId, threadId: searchThread.id },
            select: { seq: true },
          })
        )?.seq ??
        searchThread.nextMessageSeq)
      : searchThread.nextMessageSeq;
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
  if (thread.sideChatOfMessageId && historyReach === "all" && !nonOwnerChatRun) {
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
  const request = await teamChatRequest(deps.prisma, run, conversationRun, thread, messages);
  // In a team-chat conversation every request gets a run of its own, so a run reads the
  // conversation as it stood at its request, plus what that request's runs wrote. What came later
  // is another run's to answer, even when this one resumes after a wait.
  const laterTurn = (message: { seq: number; runId: string | null }) =>
    request !== null &&
    message.seq > request.seq &&
    (message.runId === null || !request.runIds.includes(message.runId));
  // A summary written past the request would bring those later turns back in.
  const summaryReadable = request === null || (thread.historyCompactedUpToSeq ?? 0) <= request.seq;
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
        const replay =
          m.role !== "user" && m.role !== "system" && !speaker && replaysToolHistory
            ? messageReplay(m)
            : undefined;
        const text = neutral(replay?.text ?? messageToAgentHistoryText(m));
        const partial = isPartialReplyClientNonce(m.clientNonce);
        const content = partial ? `${text}\n\n${PARTIAL_REPLY_NOTE}` : text;
        // Runs for someone other than the owner replay replies as everyone saw them.
        const segments = !speakers
          ? replay?.segments
          : replay?.segments?.map((segment) =>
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
        const stored = m.role === "bot" && !partial ? replay?.transcript : undefined;
        const transcript =
          stored && speakers
            ? mapTurnTranscript(stored, (value, kind) =>
                kind === "result" || kind === "reply" ? neutral(value) : value,
              )
            : stored;
        const { turn, notice } =
          m.role === "bot" && !speaker && !partial ? historyTurn(m, content, transcript) : {};
        const historyText = notice ?? content;
        return {
          ...(turn && { turn }),
          id: m.id,
          createdAt: m.createdAt?.toISOString(),
          seq: m.seq,
          role: (m.role === "user"
            ? "user"
            : m.role === "system" || notice
              ? "system"
              : "assistant") as "user" | "assistant" | "system",
          ...(speaker ? { speaker } : {}),
          waiting: m.steeringMessages.length > 0 || laterTurn(m),
          content: boundedReplay ? clipRoutineReplay(historyText) : historyText,
          ...(segments
            ? { segments: partial ? [...segments, { text: PARTIAL_REPLY_NOTE }] : segments }
            : {}),
          ...(transcript ? { transcript } : {}),
        };
      }),
      summary: summaryReadable ? thread.historyCompactionSummary : null,
      historyCompactedUpToSeq: summaryReadable ? thread.historyCompactedUpToSeq : null,
    },
    nonOwnerChatRun,
    run.sourceMessageId,
    historyReach,
  );
  const compactedHistory = selectCompactedHistory({
    messages: threadContext.messages,
    summary: threadContext.summary,
    historyCompactedUpToSeq: threadContext.historyCompactedUpToSeq,
    excludedExternalChatCount,
  });
  // The side thread's summary only covers its own turns, never the inherited prefix.
  if (thread.sideChatOfMessageId && compactedHistory.usedLocalSummary) {
    compactedHistory.history.unshift(
      ...threadContext.messages.filter((message) => message.seq < 0 && !message.waiting),
    );
  }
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
  return { people, speakers, threadContext, compactedHistory, messages, historySearchBeforeSeq };
}

export type ThreadHistory = Awaited<ReturnType<typeof readThreadHistory>>;

/**
 * Where a request in a team-chat conversation's thread was asked, and the runs that answer it:
 * this run, the run it continues for that request, and a helper whose result woke it. The
 * position is the transcript copy of the chat message the request's run answers, which is written
 * before routing and the run's own prompt, else that run's source message.
 */
async function teamChatRequest(
  prisma: RunHold["deps"]["prisma"],
  run: { id: string; delegatedFromRunId: string | null },
  conversationRun: { id: string; sourceMessageId: string | null },
  thread: { id: string; externalConversationId: string | null },
  messages: ReadonlyArray<{ id: string; seq: number }>,
): Promise<{ seq: number; runIds: string[] } | null> {
  if (!thread.externalConversationId || !conversationRun.sourceMessageId) return null;
  const runIds = [run.id, conversationRun.id, run.delegatedFromRunId].filter(
    (id): id is string => id !== null,
  );
  const answered = await prisma.externalMessage.findUnique({
    where: { runId: conversationRun.id },
    select: { threadMessage: { select: { seq: true, threadId: true } } },
  });
  if (answered?.threadMessage?.threadId === thread.id)
    return { seq: answered.threadMessage.seq, runIds };
  const sourceMessageId = conversationRun.sourceMessageId;
  const seq =
    messages.find((message) => message.id === sourceMessageId)?.seq ??
    (
      await prisma.message.findUnique({
        where: { id: sourceMessageId, threadId: thread.id },
        select: { seq: true },
      })
    )?.seq;
  return seq === undefined ? null : { seq, runIds };
}

export async function loadTurnContext(
  hold: RunHold,
  parts: {
    records: RunRecords;
    connected: ConnectedRun;
    thread: ThreadHistory;
    timing: AssemblyTiming;
  },
) {
  const { deps, run, runId } = hold;
  const {
    bot,
    messagingChannelRun,
    nonOwnerChatRun,
    peerMessage,
    routineInstructions,
    task,
    teamChatAccess,
    thread,
  } = parts.records;
  const savedContextHidden = nonOwnerChatRun && teamChatAccess === "channel";
  // Expand only the saved instructions. A watch's event data cannot select skills.
  const routinePrompt = task.routinePromptSnapshot
    ? task.prompt
    : routineInstructions !== undefined && !savedContextHidden
      ? expandSkillReferencesInPrompt(routineInstructions, parts.records.agentSkills) +
        task.prompt.slice(routineInstructions.length)
      : undefined;
  const { context, discoveredPromise, memoryScope, semanticMemory } = parts.connected;
  const { compactedHistory, messages, threadContext } = parts.thread;
  let history = compactedHistory.history.map(
    ({ id, role, content, createdAt, speaker, segments, transcript, turn }) => ({
      ...(turn ? { turn } : {}),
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
  // The send decided whether the message named this member; one it named nobody for
  // reached every member, and each may end its turn without a reply.
  const groupReplyOptional =
    Boolean(parts.records.conversationThread.groupId) &&
    run.trigger === "user" &&
    run.groupReplyOptional;
  // A teammate's update — a result, status or FYI — may always end without a reply. What it
  // said stays in the peer exchange, so a silent bot must not turn that text into an
  // owner-facing chat message. Requests and questions still need an answer.
  const allowSilentPeerMessage = botMessageAllowsSilence(peerMessage?.intent);
  const allowSilentEmptyRun =
    allowSilentPeerMessage ||
    messagingChannelRun ||
    runAllowsSilentEmpty(run.trigger) ||
    (Boolean(parts.records.conversationThread.groupId) && run.trigger === "follow_up");
  // Never repeat another bot's message in the owner's chat; a request or question that has to
  // return an answer gets a neutral notice instead of the peer's body.
  const emptyResponseText = peerMessage ? DELEGATED_EMPTY_NOTICE : undefined;
  const capabilities = semanticMemory?.describe().capabilities;
  const recallsEachRun = capabilities?.recallEachRun === true;
  const compacted = thread.historyCompactedUpToSeq != null;
  // Start the current request's check alongside normal recall without delaying the model.
  const nativeLive = !semanticMemory && !savedContextHidden;
  const eligible =
    (semanticMemory?.live || nativeLive) &&
    threadContext.includeSemanticRecall &&
    !parts.records.storedTurnCheckpoint &&
    !messagingChannelRun &&
    !parts.records.unverifiedSenderRun &&
    !parts.records.privateMemberUserId &&
    !isCallClientNonce(parts.records.sourceMessage?.clientNonce) &&
    deps.runtime.describe().capabilities.liveMemory;
  const observer =
    eligible && semanticMemory?.live
      ? liveMemory(
          {
            deps,
            run,
            bot,
            thread,
            context,
            secrets: hold.secrets,
            memory: { semantic: semanticMemory },
          },
          currentTurnMessage,
          parts.thread.speakers ? personSpeaker(parts.thread.people, run.userId) : undefined,
        )
      : undefined;
  hold.closeLiveMemory = observer?.close;
  const recallPromise =
    threadContext.includeSemanticRecall &&
    semanticMemory &&
    memoryScope &&
    capabilities?.recallOnRequestOnly !== true &&
    (compacted || recallsEachRun)
      ? parts.timing.measure("recall", () =>
          semanticMemory.recall(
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
          ),
        )
      : Promise.resolve(null);
  const [
    discovered,
    currentTurnImages,
    memoryResult,
    scratchpadContext,
    recalled,
    currentRunImageMessages,
  ] = await Promise.all([
    discoveredPromise,
    parts.timing.measure("images", () => loadCurrentTurnImages(deps, turnBlocks, context)),
    savedContextHidden
      ? Promise.resolve({ documents: [] })
      : parts.timing.measure("memory", () =>
          loadAgentMemory(deps.memory, bot.id, context, {
            today: latestEndedDate(deps.now?.() ?? new Date()),
            memberUserId: parts.records.privateMemberUserId,
          }),
        ),
    savedContextHidden
      ? Promise.resolve("")
      : parts.timing.measure("scratchpad", () =>
          loadAgentScratchpadContext(deps, {
            userTurnAt:
              run.trigger === "user" ||
              (run.trigger === "follow_up" && parts.records.sourceMessage?.role === "user")
                ? run.createdAt
                : undefined,
            spaceId: run.spaceId,
            botId: bot.id,
            memberUserId: parts.records.privateMemberUserId,
          }),
        ),
    recallPromise,
    // A run owns its source message and steering bound to it, including waiting-input
    // replies. message.runId alone is display linkage: a send during background work
    // points at that run but waits for its continuation. Read independently of history.
    parts.timing.measure("image_messages", () =>
      loadCurrentRunImageMessages(deps.prisma, {
        id: runId,
        threadId: thread.id,
        botId: run.botId,
        trigger: run.trigger,
        // Steering still needs a fresh read, but the immutable source blocks are already open.
        sourceMessageId:
          parts.records.sourceMessage &&
          parts.records.sourceMessage.id === run.sourceMessageId &&
          !storedMessageBlocks(parts.records.sourceMessage).some((block) => block.kind === "image")
            ? null
            : run.sourceMessageId,
      }),
    ),
  ]);
  parts.timing.contextJoined();
  // The content extension decrypts imageHandling after filtering on plain kind.
  const confirmedRunImages = currentRunImageMessages.flatMap((message) =>
    storedMessageBlocks(message).filter(
      (block) => isModelImageBlock(block) && block.imageHandling === "confirm",
    ),
  );
  const currentRunRequiresImageInput = confirmedRunImages.length > 0;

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
    routinePrompt,
    semanticMemoryEnabled,
    recalledMemories,
    liveMemory: observer,
    useNativeLiveMemory:
      eligible && nativeLive && ownerMemoryTurn({ run, bot, thread }, currentTurnMessage),
  };
}

export type TurnContext = Awaited<ReturnType<typeof loadTurnContext>>;
