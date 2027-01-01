import type { Run, RunStatus, RunTrigger, ThreadMessage, ThreadSnapshot } from "@rakazo/contracts";
import { promptSuggestionFromPayload, RUN_TRIGGERS } from "@rakazo/contracts";
import {
  clearQuotaWaitActivity,
  isRunTerminalEvent,
  progressMessageId,
  reduceLiveMessageBlocks,
  runFailureError,
  settleRunSubagents,
  showsAsLiveStep,
  stopsRunHelpers,
  subagentBlockFromPayload,
} from "../messages/events.js";
import { isToolQuestionOpen } from "../messages/interactive-card-state.js";
import type { ThreadHistory } from "../messages/message-pages.js";
import {
  mergeThreadHistory,
  recordThreadImageSkips,
  upsertMessageById,
} from "../messages/message-pages.js";
import { payloadAuthor, replyMetadata } from "../messages/message-replies.js";
import { isMidTurnCardMessage } from "../messages/message-text.js";
import {
  BACKGROUND_HELPER_TRIGGER,
  isActive,
  isBackgroundRunTrigger,
  QUEUE_HOLDING_RUN_STATUSES,
} from "../runs/run-state.js";
import { takeLiveMessage, updateCloudAgentMessages } from "./thread-message-updates.js";

/** A thread event as a client receives it from the live stream. */
export type ThreadSnapshotEvent = {
  type: string;
  id?: string;
  seq?: number;
  threadId?: string;
  botId?: string;
  runId?: string;
  createdAt?: string;
  payload?: Record<string, unknown>;
};

/** A run as live events report it; a refresh brings the full record. */
export type LiveThreadRun = Pick<Run, "id"> &
  Partial<Omit<Run, "id" | "status">> & { status: string };

/**
 * A message as a thread holds it between refreshes. Rows built from live events (progress, tool
 * steps, subagents) have no message seq: the event's seq counts thread events, not messages.
 */
export type LiveThreadMessage = Omit<ThreadMessage, "threadId" | "seq" | "createdAt"> &
  Partial<Pick<ThreadMessage, "threadId" | "seq" | "createdAt">>;

/** The parts of a thread snapshot that live events patch; each app's snapshot extends it. */
export type LiveThreadSnapshot = ThreadHistory<LiveThreadMessage> & {
  groupId?: string;
  botId?: string;
  cursor?: number;
  messages: LiveThreadMessage[];
  run: LiveThreadRun | null;
  activeRuns?: LiveThreadRun[];
  latestTerminal?: ThreadSnapshot["latestTerminal"];
  members?: { botId: string; status?: string }[];
  promptSuggestion?: ThreadSnapshot["promptSuggestion"];
};

const runTriggers = new Set<string>(RUN_TRIGGERS);

export function activeThreadRuns<R extends LiveThreadRun>(
  snapshot: { run: R | null; activeRuns?: R[] } | null,
): R[] {
  return snapshot?.activeRuns ?? (snapshot?.run ? [snapshot.run] : []);
}

/** The last visible failure wins until a newer visible run ends. Otherwise show
 * pending user action ahead of busy work, newest first within each class. */
export function groupRunHeadline<R extends LiveThreadRun>(
  active: readonly R[],
  failure: R | null,
): R | null {
  if (failure) return failure;
  let primary: R | null = null;
  const waiting = (run: R) => run.status === "waiting_input" || run.status === "waiting_takeover";
  for (const run of active) {
    if (!primary || (waiting(run) !== waiting(primary) ? waiting(run) : newerRun(run, primary)))
      primary = run;
  }
  return primary;
}

export function isThreadSnapshotEvent(event: {
  type: string;
  payload?: Record<string, unknown>;
}): boolean {
  return (
    event.type === "thread.cleared" ||
    event.type === "thread.progress" ||
    event.type === "thread.subagent" ||
    event.type === "thread.cloud_agent" ||
    event.type === "agent.tool.called" ||
    event.type === "agent.tool.completed" ||
    event.type === "thread.message.created" ||
    event.type === "thread.message.updated" ||
    (event.type === "thread.meta" && Boolean(promptSuggestionFromPayload(event.payload))) ||
    event.type === "run.started" ||
    event.type === "run.waiting_input" ||
    event.type === "computer.takeover.requested" ||
    event.type === "computer.takeover.released" ||
    isRunTerminalEvent(event)
  );
}

/**
 * Apply one live event to the open thread. Every app's snapshot accepts the full run and message
 * records built here, so the result keeps the caller's snapshot type. Computer status is not
 * part of this: it has its own reducer and refresh.
 */
export function reduceThreadSnapshot<S extends LiveThreadSnapshot>(
  prev: S | null,
  event: ThreadSnapshotEvent,
): S | null {
  if (!prev) return null;
  const next = reduce(prev, event);
  if (next.groupId && next.activeRuns && next.activeRuns !== prev.activeRuns) {
    const failure = next.run?.status === "failed" ? next.run : null;
    return { ...next, run: groupRunHeadline(next.activeRuns, failure) } as S;
  }
  return next as S;
}

function reduce(prev: LiveThreadSnapshot, event: ThreadSnapshotEvent): LiveThreadSnapshot {
  // A refresh can outrun the stream, which then delivers events the snapshot already holds.
  if (event.seq !== undefined && prev.cursor !== undefined && event.seq <= prev.cursor) return prev;
  const payload = event.payload ?? {};
  // The replay cursor follows every applied event, including ones that change nothing visible.
  const cursor = event.seq ?? prev.cursor;
  const advanced = () => (cursor === prev.cursor ? prev : { ...prev, cursor });
  const savedPeerUpdate =
    event.type === "thread.message.created" &&
    !event.runId &&
    !payload.author &&
    Array.isArray(payload.blocks) &&
    payload.blocks.some((block) => block?.kind === "bot_message_received");
  if (
    prev.run?.retryable &&
    ((event.type === "thread.message.created" && payload.role === "user" && !savedPeerUpdate) ||
      (event.type === "run.started" && event.botId === prev.run.botId))
  ) {
    // Group chats can retain the failure banner after the conversation has moved on.
    prev = { ...prev, run: { ...prev.run, retryable: false } };
  }
  if (stopsRunHelpers(event)) {
    const messages = settleRunSubagents(prev.messages, event.runId);
    if (messages !== prev.messages) prev = { ...prev, messages };
  }

  if (event.type === "thread.cleared") {
    const {
      skippedImageIds: _skips,
      latestTerminal: _terminal,
      promptSuggestion: _suggestion,
      ...rest
    } = prev;
    return {
      ...rest,
      cursor,
      messages: [],
      olderCursor: null,
      run: null,
      activeRuns: [],
      ...(prev.promptSuggestion ? { promptSuggestion: null } : {}),
    };
  }
  if (event.type === "thread.meta") {
    const suggestion = promptSuggestionFromPayload(payload);
    if (!suggestion || !event.runId) return advanced();
    if (activeThreadRuns(prev).some((candidate) => isActive(candidate.status as RunStatus))) {
      return advanced();
    }
    return { ...prev, cursor, promptSuggestion: { runId: event.runId, text: suggestion.text } };
  }
  if (event.type === "run.started") {
    // Background runs (ticket work) stay invisible in the transcript; the server
    // already filters their events and snapshots, this guards a late arrival.
    if (isBackgroundRunTrigger(typeof payload.trigger === "string" ? payload.trigger : undefined)) {
      return advanced();
    }
    const members = updateMemberStatus(prev.members, event.botId, "running");
    if (!event.runId) {
      return members === prev.members && !prev.promptSuggestion
        ? advanced()
        : {
            ...prev,
            cursor,
            members,
            ...(prev.promptSuggestion ? { promptSuggestion: null } : {}),
          };
    }
    const runId = event.runId;
    const previousRun =
      prev.activeRuns?.find((candidate) => candidate.id === runId) ??
      (prev.run?.id === runId ? prev.run : undefined);
    const liveId = progressMessageId(event);
    const messages = prev.messages.flatMap((message) => {
      if (message.id !== liveId) return [message];
      const blocks = clearQuotaWaitActivity(message.blocks);
      if (blocks === message.blocks) return [message];
      return blocks.length ? [{ ...message, blocks }] : [];
    });
    const run = runFromStartedEvent(event, runId, previousRun);
    if (!run.userId && prev.run?.id === run.id) run.userId = prev.run.userId;
    // Paused cards remain answerable when new work starts in any thread.
    const activeRuns = [
      ...activeThreadRuns(prev).filter(
        (candidate) => candidate.id !== run.id && isActive(candidate.status as RunStatus),
      ),
      run,
    ];
    return {
      ...prev,
      cursor,
      members,
      messages,
      run: prev.groupId && prev.run?.status === "failed" && prev.run.id !== run.id ? prev.run : run,
      activeRuns,
      ...(prev.promptSuggestion ? { promptSuggestion: null } : {}),
    };
  }
  if (event.type === "run.waiting_input" || event.type === "computer.takeover.requested") {
    const status = event.type === "run.waiting_input" ? "waiting_input" : "waiting_takeover";
    const runId = event.runId;
    // Both waits name whose answer they wait on; a ticket run has no run.started to say so.
    const userId =
      typeof payload.userId === "string" && payload.userId.length > 0 ? payload.userId : undefined;
    const knownInRun = Boolean(runId && prev.run?.id === runId);
    const knownInActive = Boolean(
      runId && prev.activeRuns?.some((candidate) => candidate.id === runId),
    );
    const alreadyTerminal =
      (knownInRun && prev.run && !isActive(prev.run.status as RunStatus)) ||
      Boolean(runId && !knownInActive && prev.latestTerminal?.id === runId);
    if (alreadyTerminal) return advanced();
    // Peer bot_message runs are omitted from snapshots while busy; the first wait
    // event is how an open thread learns they need ask/takeover UI.
    const needsInsert = Boolean(runId) && !knownInRun && !knownInActive;
    const changes = (candidate: LiveThreadRun) =>
      isActive(candidate.status as RunStatus) &&
      (candidate.status !== status || Boolean(userId && candidate.userId !== userId));
    const runChanged = Boolean(knownInRun && prev.run && changes(prev.run));
    const activeRunChanged = Boolean(
      knownInActive &&
        prev.activeRuns?.some((candidate) => candidate.id === runId && changes(candidate)),
    );
    const members = updateMemberStatus(prev.members, event.botId, status);
    // Both pauses delete the run's progress events server-side; drop the live bubble so a
    // missed message.created cannot leave "working…" stuck next to the waiting card.
    const liveId = progressMessageId(event);
    const messages = prev.messages.some((message) => message.id === liveId)
      ? prev.messages.filter((message) => message.id !== liveId)
      : prev.messages;
    if (
      !runChanged &&
      !activeRunChanged &&
      !needsInsert &&
      members === prev.members &&
      messages === prev.messages
    ) {
      return advanced();
    }
    if (needsInsert && runId) {
      const waitingRun: LiveThreadRun = {
        id: runId,
        botId: event.botId,
        threadId: event.threadId ?? prev.threadId,
        taskId: runId,
        ...(userId ? { userId } : {}),
        status,
        trigger: RUN_TRIGGERS.find((value) => value === payload.trigger) ?? "bot_message",
        routineId: null,
        modelProvider: null,
        modelId: null,
        error: null,
        startedAt: event.createdAt,
        completedAt: null,
        createdAt:
          typeof payload.runCreatedAt === "string" ? payload.runCreatedAt : event.createdAt,
      };
      const activeRuns = [
        ...activeThreadRuns(prev).filter(
          (candidate) => candidate.id !== runId && candidate.status !== "failed",
        ),
        waitingRun,
      ];
      const promoteWaiting =
        !prev.run ||
        (waitingRun.trigger !== BACKGROUND_HELPER_TRIGGER &&
          prev.run.status !== "waiting_input" &&
          prev.run.status !== "waiting_takeover");
      return {
        ...prev,
        cursor,
        members,
        messages,
        run:
          promoteWaiting && !(prev.groupId && prev.run?.status === "failed")
            ? waitingRun
            : prev.run,
        activeRuns,
      };
    }
    const settle = (candidate: LiveThreadRun) => ({
      ...candidate,
      status,
      ...(userId ? { userId } : {}),
    });
    return {
      ...prev,
      cursor,
      members,
      messages,
      run: runChanged && prev.run ? settle(prev.run) : prev.run,
      activeRuns: activeRunChanged
        ? prev.activeRuns?.map((candidate) =>
            candidate.id === runId ? settle(candidate) : candidate,
          )
        : prev.activeRuns,
    };
  }
  if (event.type === "computer.takeover.released") {
    const runId = event.runId;
    const settle = (candidate: LiveThreadRun): LiveThreadRun =>
      runId && candidate.id === runId && candidate.status === "waiting_takeover"
        ? { ...candidate, status: "queued" }
        : candidate;
    const nextRun = prev.run ? settle(prev.run) : prev.run;
    const activeChanged = Boolean(
      runId &&
        prev.activeRuns?.some(
          (candidate) => candidate.id === runId && candidate.status === "waiting_takeover",
        ),
    );
    if (nextRun === prev.run && !activeChanged) return advanced();
    const members = prev.members?.some(
      (member) => member.botId === event.botId && member.status === "waiting_takeover",
    )
      ? updateMemberStatus(prev.members, event.botId, "queued")
      : prev.members;
    return {
      ...prev,
      cursor,
      members,
      run: nextRun,
      activeRuns: activeChanged ? prev.activeRuns?.map(settle) : prev.activeRuns,
    };
  }
  if (isRunTerminalEvent(event)) {
    const activeRuns = prev.activeRuns?.filter((candidate) => candidate.id !== event.runId);
    const nextMemberRun = activeRuns?.find((candidate) => candidate.botId === event.botId);
    const failure = runFailureError(event);
    const primaryEnded = prev.run?.id === event.runId ? prev.run : null;
    // In a group the failing run may be a member run rather than the displayed one, so look
    // it up in activeRuns as well or its error would be dropped with it.
    const endedRun =
      primaryEnded ?? prev.activeRuns?.find((candidate) => candidate.id === event.runId) ?? null;
    const trigger = RUN_TRIGGERS.find((value) => value === payload.trigger) ?? endedRun?.trigger;
    const createdAt = typeof payload.runCreatedAt === "string" ? payload.runCreatedAt : undefined;
    const completedAt = typeof payload.completedAt === "string" ? payload.completedAt : null;
    const terminal =
      endedRun ??
      (event.runId && trigger ? { id: event.runId, trigger, botId: event.botId } : null);
    const failedRun =
      terminal && failure
        ? {
            ...terminal,
            ...(createdAt ? { createdAt, completedAt } : {}),
            status: "failed",
            error: failure,
            ...(payload.retryable === true ? { retryable: true } : {}),
          }
        : null;
    const previousFailure = prev.run?.status === "failed" ? prev.run : null;
    const visibleTerminal =
      terminal && trigger !== "bot_message" && !isBackgroundRunTrigger(trigger);
    const incoming =
      visibleTerminal && createdAt ? { id: terminal.id, createdAt, completedAt } : undefined;
    const previous = prev.latestTerminal ?? previousFailure;
    const newest =
      visibleTerminal && (!incoming || !previous || newerRun(incoming, previous, true));
    const remainingFailure = newest ? failedRun : previousFailure;
    return {
      ...prev,
      cursor,
      ...(prev.groupId && newest && incoming ? { latestTerminal: incoming } : {}),
      messages: prev.messages.filter((message) => message.id !== progressMessageId(event)),
      members: updateMemberStatus(prev.members, event.botId, nextMemberRun?.status ?? "idle"),
      run:
        prev.groupId && activeRuns
          ? remainingFailure
          : ((visibleTerminal ? failedRun : null) ??
            (primaryEnded ? (activeRuns?.[0] ?? null) : prev.run)),
      activeRuns,
    };
  }
  if (event.type === "agent.tool.called" && !showsAsLiveStep(payload.name)) return advanced();
  if (event.type === "thread.progress" || event.type === "agent.tool.called") {
    const liveId = progressMessageId(event);
    const tail = prev.messages.at(-1);
    if (
      event.type === "thread.progress" &&
      tail?.id === liveId &&
      !hasStaleProgressBeforeTail(prev.messages, liveId)
    ) {
      const blocks = reduceLiveMessageBlocks(tail.blocks, { type: "progress", payload });
      if (blocks.length === 0) {
        return { ...prev, cursor, messages: prev.messages.slice(0, -1) };
      }
      const messages = prev.messages.slice();
      messages[messages.length - 1] = liveRow(prev, event, liveId, blocks);
      return { ...prev, cursor, messages };
    }
    const { previous, remaining } = takeLiveMessage(prev.messages, liveId);
    const blocks = reduceLiveMessageBlocks(
      previous?.blocks ?? [],
      event.type === "thread.progress"
        ? { type: "progress", payload }
        : { type: "tool", name: String(payload.name ?? "") },
    );
    return {
      ...prev,
      cursor,
      messages: blocks.length ? [...remaining, liveRow(prev, event, liveId, blocks)] : remaining,
    };
  }
  if (event.type === "agent.tool.completed") return advanced();
  if (event.type === "thread.subagent") {
    const block = subagentBlockFromPayload(payload);
    const next = liveRow(prev, event, `subagent:${block.agentId}`, [block]);
    // The subagent row goes before the run's streamed answer, which keeps growing below it.
    const without: LiveThreadMessage[] = [];
    const kept: LiveThreadMessage[] = [];
    for (const message of prev.messages) {
      if (message.id === next.id) continue;
      if (message.id.startsWith("progress:")) {
        if (message.runId) kept.push(message);
      } else {
        without.push(message);
      }
    }
    return { ...prev, cursor, messages: [...without, next, ...kept] };
  }
  if (event.type === "thread.cloud_agent") {
    return { ...prev, cursor, messages: updateCloudAgentMessages(prev.messages, payload) };
  }
  if (event.type === "thread.message.created" || event.type === "thread.message.updated") {
    const blocks = (payload.blocks as ThreadMessage["blocks"] | undefined) ?? [];
    const id = String(payload.messageId ?? event.id ?? `msg:${cursor ?? 0}`);
    const known = prev.messages.find((message) => message.id === id);
    // An attachment edit changes a saved user message in place. An unloaded older message
    // comes back with the edit when the reader pages to it.
    if (event.type === "thread.message.updated" && payload.role === "user") {
      const skipped = blocks.flatMap((block) =>
        block.kind === "image" && block.skipModel ? [block.artifactId] : [],
      );
      return recordThreadImageSkips(
        {
          ...prev,
          cursor,
          messages: known ? upsertMessageById(prev.messages, { ...known, blocks }) : prev.messages,
        },
        id,
        skipped,
      );
    }
    // The message's own seq, which a pending send matches to recognize its echo.
    const seq = typeof payload.seq === "number" ? payload.seq : known?.seq;
    const next: LiveThreadMessage = {
      id,
      // Inline cards act on the message's thread, so live messages carry it too.
      threadId: known?.threadId ?? event.threadId ?? prev.threadId,
      ...(seq === undefined ? {} : { seq }),
      role: (payload.role as ThreadMessage["role"] | undefined) ?? "bot",
      blocks,
      botId: event.botId ?? (typeof payload.botId === "string" ? payload.botId : undefined),
      runId: event.runId,
      // An update can leave the call id out — the `end_call` marker does — so keep the one
      // the message already carries instead of dropping it out of its call.
      callId: typeof payload.callId === "string" ? payload.callId : known?.callId,
      ...payloadAuthor(payload, known),
      ...replyMetadata(payload, known),
      createdAt: known?.createdAt ?? event.createdAt,
    };
    const replacedSubagentIds = new Set(
      blocks.filter((block) => block.kind === "subagent").map((block) => block.agentId),
    );
    const { previous: live, remaining } = takeLiveMessage(prev.messages, progressMessageId(event));
    // A live subagent placeholder gives way to the saved card; the saved card itself stays put.
    const without = remaining.filter(
      (message) => message.id === id || !replacedSubagent(message, replacedSubagentIds),
    );
    // Helper execution stays in its own thread. A pending tool_question enters activeRuns so the
    // card is answerable, and answering either card ends that waiting state here.
    const requestRunId = event.runId ?? known?.runId;
    const pendingHelperToolQuestion =
      Boolean(requestRunId) &&
      payload.trigger === BACKGROUND_HELPER_TRIGGER &&
      blocks.some((block) => isToolQuestionOpen(block)) &&
      !activeThreadRuns(prev).some((run) => run.id === requestRunId);
    const settledHelper =
      ((blocks.some((block) => block.kind === "ask") &&
        blocks.every((block) => block.kind !== "ask" || block.status === "answered")) ||
        (blocks.some((block) => block.kind === "tool_question") &&
          blocks.every((block) => !isToolQuestionOpen(block)))) &&
      activeThreadRuns(prev).some(
        (run) => run.id === requestRunId && run.trigger === BACKGROUND_HELPER_TRIGGER,
      );
    const activeRuns: LiveThreadRun[] | undefined =
      pendingHelperToolQuestion && requestRunId
        ? [
            ...activeThreadRuns(prev),
            {
              id: requestRunId,
              botId: event.botId,
              threadId: event.threadId ?? prev.threadId,
              taskId: requestRunId,
              ...(typeof payload.userId === "string" ? { userId: payload.userId } : {}),
              status: "running",
              trigger: "helper",
              routineId: null,
              modelProvider: null,
              modelId: null,
              error: null,
              startedAt: event.createdAt,
              completedAt: null,
              createdAt: event.createdAt,
            },
          ]
        : settledHelper
          ? activeThreadRuns(prev).filter((run) => run.id !== requestRunId)
          : prev.activeRuns;
    const messages = upsertMessageById(without, next);
    // Tool cards can be posted mid-turn. The streamed reply keeps growing below it.
    if (live && isMidTurnCardMessage(blocks)) messages.push(live);
    return {
      ...prev,
      cursor,
      messages,
      activeRuns,
      run: settledHelper && prev.run?.id === requestRunId ? (activeRuns?.[0] ?? null) : prev.run,
      ...(event.type === "thread.message.created" && prev.promptSuggestion
        ? { promptSuggestion: null }
        : {}),
    };
  }
  return prev;
}

function runFromStartedEvent(
  event: ThreadSnapshotEvent,
  runId: string,
  previous: LiveThreadRun | undefined,
): LiveThreadRun {
  const trigger = event.payload?.trigger;
  const routineId = event.payload?.routineId;
  const routineName = event.payload?.routineName;
  const userId = event.payload?.userId;
  return {
    ...previous,
    id: runId,
    botId: event.botId ?? previous?.botId,
    threadId: event.threadId ?? previous?.threadId,
    taskId: previous?.taskId ?? runId,
    status: "running",
    trigger:
      typeof trigger === "string" && runTriggers.has(trigger)
        ? (trigger as RunTrigger)
        : (previous?.trigger ?? "user"),
    routineId: typeof routineId === "string" ? routineId : (previous?.routineId ?? null),
    ...(typeof routineName === "string" ? { routineName } : {}),
    ...(typeof userId === "string" ? { userId } : {}),
    modelProvider: previous?.modelProvider ?? null,
    modelId: previous?.modelId ?? null,
    error: null,
    startedAt: previous?.startedAt ?? event.createdAt,
    completedAt: null,
    createdAt:
      typeof event.payload?.runCreatedAt === "string"
        ? event.payload.runCreatedAt
        : (previous?.createdAt ?? event.createdAt),
  };
}

function hasStaleProgressBeforeTail(
  messages: readonly LiveThreadMessage[],
  liveId: string,
): boolean {
  for (let i = 0; i < messages.length - 1; i++) {
    const message = messages[i]!;
    if (message.id === liveId || (message.id.startsWith("progress:") && !message.runId)) {
      return true;
    }
  }
  return false;
}

function liveRow(
  prev: LiveThreadSnapshot,
  event: ThreadSnapshotEvent,
  id: string,
  blocks: ThreadMessage["blocks"],
): LiveThreadMessage {
  return {
    id,
    threadId: event.threadId ?? prev.threadId,
    role: "bot",
    blocks,
    botId: event.botId,
    runId: event.runId,
    createdAt: event.createdAt,
  };
}

function updateMemberStatus(
  members: LiveThreadSnapshot["members"],
  botId: string | undefined,
  status: string,
): LiveThreadSnapshot["members"] {
  const member = botId ? members?.find((candidate) => candidate.botId === botId) : undefined;
  if (!member || member.status === status) return members;
  return members?.map((candidate) =>
    candidate.botId === botId ? { ...candidate, status } : candidate,
  );
}

function replacedSubagent(message: LiveThreadMessage, agentIds: ReadonlySet<string>) {
  if (agentIds.size === 0) return false;
  return message.blocks.some((block) => block.kind === "subagent" && agentIds.has(block.agentId));
}

/**
 * Reflect a committed direct-message send before its follow-up snapshot arrives.
 *
 * threads.send returns only after the message and run are durable. Keeping that
 * receipt prevents a transient snapshot/SSE interruption from showing a stored
 * user bubble with no working state. A matching live run always wins, and the
 * next durable event or refresh still supplies the authoritative status.
 */
export function applyThreadSendReceipt<S extends LiveThreadSnapshot>(
  snapshot: S | null,
  receipt: { botId: string; runId: string; taskId: string; createdAt?: string },
  terminalRunIds: ReadonlySet<string> = new Set(),
): S | null {
  if (
    !snapshot ||
    snapshot.groupId ||
    snapshot.botId !== receipt.botId ||
    snapshot.run?.id === receipt.runId ||
    terminalRunIds.has(receipt.runId)
  ) {
    return snapshot;
  }
  const currentRuns = activeThreadRuns(snapshot);
  if (
    currentRuns.some(
      (run) => run.id === receipt.runId || QUEUE_HOLDING_RUN_STATUSES.some((s) => s === run.status),
    )
  )
    return snapshot;
  const createdAt = receipt.createdAt ?? new Date().toISOString();
  const run: Run = {
    id: receipt.runId,
    botId: receipt.botId,
    threadId: snapshot.threadId,
    taskId: receipt.taskId,
    status: "queued",
    trigger: "user",
    routineId: null,
    modelProvider: null,
    modelId: null,
    error: null,
    startedAt: null,
    completedAt: null,
    createdAt,
  };
  return {
    ...snapshot,
    run,
    activeRuns: [...currentRuns.filter((r) => isActive(r.status as RunStatus)), run],
  };
}

/** Remember a finished run so a late send receipt cannot show it as queued again. */
export function rememberTerminalRun(terminalRunIds: Set<string>, event: ThreadSnapshotEvent) {
  if (!event.runId || !isRunTerminalEvent(event)) return;
  terminalRunIds.add(event.runId);
  if (terminalRunIds.size > 100) {
    const oldest = terminalRunIds.values().next().value;
    if (oldest !== undefined) terminalRunIds.delete(oldest);
  }
}

export function mergeThreadSnapshot<S extends LiveThreadSnapshot>(
  prev: S | null,
  next: S,
  preserveLoadedHistory = false,
  windowCursor: number | null = null,
): S {
  // A threads.get started before SSE caught up must not wipe newer live state
  // (e.g. ask cards applied after send's post-refresh request was already in flight).
  if (prev && prev.threadId === next.threadId && (prev.cursor ?? -1) > (next.cursor ?? -1)) {
    return prev;
  }
  return mergeThreadHistory(prev, next, preserveLoadedHistory, windowCursor);
}

/**
 * Apply a threads.get refresh without clobbering newer event-sourced takeover state.
 *
 * A refresh that started earlier can still return running+busyBotName after the client
 * already applied waiting_takeover. That stale snapshot shares the cursor already applied.
 * A newer cursor is the release (or a later run) and replaces the waiting status.
 * Cursor comparisons only apply within the same thread.
 * Stop clears run/busy optimistically so an in-flight refresh cannot revive the run before
 * its run.cancelled event lands; an older-cursor refresh must keep that cleared local state.
 */
export function reconcileRefreshedThread<
  C extends { busyBotName?: string | null },
  S extends LiveThreadSnapshot & { computer?: C },
>(
  prev: S | null,
  snap: S,
  prevComputer: C | null,
  preserveLoadedHistory = false,
  windowCursor: number | null = null,
): { snapshot: S; computer: C | null } {
  const sameThread = Boolean(prev && prev.threadId === snap.threadId);

  if (sameThread && prev && (snap.cursor ?? -1) < (prev.cursor ?? -1)) {
    // A subscription can advance the cursor with progress before the send-triggered refresh
    // returns the new run record. Hydrate that matching run without rolling the transcript back.
    // Optimistic stop removes the matching progress message, so an older refresh cannot revive it.
    const refreshedRun = snap.run;
    const hasMatchingLiveProgress = Boolean(
      refreshedRun &&
        prev.messages.some(
          (message) =>
            message.runId === refreshedRun.id && message.id === `progress:${refreshedRun.id}`,
        ),
    );
    if (!prev.run && refreshedRun && hasMatchingLiveProgress) {
      return {
        snapshot: {
          ...prev,
          run: refreshedRun,
          activeRuns: snap.activeRuns,
          computer: snap.computer,
        },
        computer: snap.computer ?? null,
      };
    }
    // Progress can advance the thread cursor while embedded computer status from threads.get
    // is still useful — but only while a live run remains. Preserve event-sourced
    // waiting_takeover clears and optimistic stop clears.
    const preserveLocalComputer =
      prev.run?.status === "waiting_takeover" ||
      !prev.run ||
      !isActive(prev.run.status as RunStatus);
    return {
      snapshot: prev,
      computer: preserveLocalComputer ? prevComputer : (snap.computer ?? null),
    };
  }

  let snapshot = mergeThreadSnapshot(prev, snap, preserveLoadedHistory, windowCursor);
  let computer = snap.computer ?? null;

  const localWaiting =
    sameThread &&
    prev?.cursor === snapshot.cursor &&
    prev?.run?.status === "waiting_takeover" &&
    snapshot.run?.id === prev.run.id &&
    snapshot.run.status !== "waiting_takeover" &&
    isActive(snapshot.run.status as RunStatus);

  if (localWaiting && snapshot.run) {
    const runId = snapshot.run.id;
    snapshot = {
      ...snapshot,
      run: { ...snapshot.run, status: "waiting_takeover" },
      activeRuns: snapshot.activeRuns?.map((run) =>
        run.id === runId ? { ...run, status: "waiting_takeover" } : run,
      ),
    };
    if (computer?.busyBotName) computer = { ...computer, busyBotName: null };
  } else if (snapshot.run?.status === "waiting_takeover" && computer?.busyBotName) {
    computer = { ...computer, busyBotName: null };
  }

  return { snapshot, computer };
}

// Matches runs_thread_terminal_idx. A sweep may publish an older end last.
function newerRun(
  candidate: Pick<LiveThreadRun, "id" | "createdAt" | "completedAt">,
  previous: Pick<LiveThreadRun, "id" | "createdAt" | "completedAt">,
  terminal = false,
) {
  const created = candidate.createdAt ?? "";
  const prior = previous.createdAt ?? "";
  if (terminal) {
    const end = candidate.completedAt ?? created;
    const previousEnd = previous.completedAt ?? prior;
    if (end !== previousEnd) return end > previousEnd;
  }
  return created && created === prior ? candidate.id > previous.id : created > prior;
}
