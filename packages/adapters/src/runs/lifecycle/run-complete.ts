import {
  DEFAULT_CONTEXT_STRATEGY,
  historyCompactJob,
  memoryRetainTurnJob,
} from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import {
  BACKGROUND_HELPER_TRIGGER,
  containsSecret,
  displayName,
  foldedPeerUpdateBlocks,
  isBackgroundRunTrigger,
  isQuietPeerUpdate,
  quietDelegatedReplyBlocks,
  redactSecrets,
  withoutLastToolStepNotes,
} from "@rakazo/core";
import { bestEffort, getLogger } from "@rakazo/logging";
import { resolveBotWorkspacePath } from "../../computers/screens/computer-support.js";
import {
  answeredSteeringMessageIds,
  retainsConversationTurn,
} from "../../memory/conversation-memory.js";
import {
  peerUpdateEndsQuietly,
  returnBotMessageOutcome,
  returnDelegatedReplyQuietly,
} from "../../messaging/bot-messages.js";
import { BROADCAST_TEAM_CHAT_REPLY } from "../../messaging/team-chat/team-chat-tools.tool-definition.js";
import { clearRoutineBackoff } from "../../routines/routine-backoff.js";
import { deleteSpentRoutine } from "../../routines/routine-end.js";
import { isStrategicInitiativeRun } from "../../routines/strategic-initiative.js";
import {
  COMPACTION_BATCH_SIZE,
  HISTORY_WINDOW_SIZE,
  shouldEnqueueCompaction,
} from "../../runtime/context/history-compaction.js";
import { returnHelperOutcome } from "../../tasks/background-helpers.js";
import { handbackSaveTarget, replySaveTimeout } from "../assembly/run-computer.js";
import type { RunContext } from "../assembly/run-context.js";
import { redactBlocks } from "../assembly/run-messages.js";
import {
  completionMessageSegments,
  emptyDelegatedToolTurnShouldFail,
  runAllowsSilentEmpty,
  TOOL_STEPS_WITHOUT_RESPONSE,
} from "../assembly/run-replies.prompt.js";
import {
  isNoResponseReply,
  isPlaceholderReply,
  peerReplyWithoutSentinel,
  stripNoResponseReply,
} from "../assembly/silent-reply.js";
import { keptTurnTranscript, saveLatestStepScreenshot } from "../turn/tool-step-calls.js";
import { enqueueSteeringContinuation, renewRunLease } from "./run-lifecycle.js";
import {
  completionMarksUnread,
  completionNotificationBody,
  completionNotificationPreview,
  notifyRun,
  runSendsFinishNotification,
} from "./run-notifications.js";
import {
  flushPendingTools,
  flushProgress,
  recordExplicitNoResponse,
  withReplyToolOutcomes,
} from "./run-progress.js";
import {
  assistantTurnSeparator,
  botMessageOutcomeFromMidTurn,
  finalBlocksAfterMidTurnProgress,
} from "./user-progress.js";

async function hasEarlierBotMessage(ctx: RunContext): Promise<boolean> {
  const earlier = await ctx.deps.prisma.message.findFirst({
    where: { runId: ctx.runId, role: "bot" },
    select: { id: true },
  });
  return Boolean(earlier);
}

/**
 * Silence needs the send to still call the reply optional (a person who names the member while
 * it works makes it required) and nothing of this run already in the chat, such as an ask card.
 */
async function groupSilenceStillAllowed(ctx: RunContext) {
  const { prisma } = ctx.deps;
  const current = await prisma.run.findUnique({
    where: { id: ctx.runId },
    select: { groupReplyOptional: true },
  });
  if (current?.groupReplyOptional !== true) return false;
  return !(await hasEarlierBotMessage(ctx));
}

/** Finalization deletes steering claims, so collect them before either completion path. */
export async function conversationRetentionMessages(
  ctx: RunContext,
): Promise<string[] | undefined> {
  const { run, thread } = ctx;
  if (
    !retainsConversationTurn({
      trigger: run.trigger,
      sourceMessageId: run.sourceMessageId,
      runBotId: run.botId,
      threadBotId: thread.botId,
      threadGroupId: thread.groupId,
      nonOwnerChatRun: ctx.source.messagingChannelRun,
      provider: ctx.memory.semantic,
    })
  )
    return undefined;
  return answeredSteeringMessageIds(ctx.deps, ctx.runId);
}

export async function enqueueConversationRetention(
  ctx: RunContext,
  messageIds: string[] | undefined,
) {
  if (!messageIds) return;
  await ctx.deps.jobs
    .enqueue(memoryRetainTurnJob(ctx.runId, messageIds))
    .catch((error) => getLogger().error("memory.retain-turn enqueue failed", error));
}

/** The turn ended: apply a scripted runtime's files and memory, then finalize the reply. */
export async function completeRun(
  ctx: RunContext,
  mark?: (stage: "checkpoint_start" | "checkpoint_done") => void,
) {
  const { deps, run, runId, bot, thread } = ctx;
  const { reply } = ctx.state;
  recordExplicitNoResponse(reply, reply.assistantTurnText);
  ctx.computer.lazy.throwIfFailed();
  if (ctx.state.approval.pausePending || !ctx.state.lease.valid) return;
  ctx.tools.approvedReplays.assertDrained();
  reply.pendingProgress += reply.redactor.finish();
  await flushProgress(ctx);

  await applyScriptedTurns(ctx);

  const checkpoint = ctx.computer.checkpoint;
  const target =
    ctx.computer.lazy.ready &&
    checkpoint.hasLocalChanges() &&
    deps.home.describe?.().id === "object-storage"
      ? await handbackSaveTarget(ctx)
      : undefined;
  const backup = target
    ? {
        name: "computer.checkpoint" as const,
        payload: { computerId: ctx.computer.stored.id, target },
        replaceKey: `computer.checkpoint:${runId}`,
        availableAt: new Date(Date.now() + replySaveTimeout(deps.home) + 60_000),
      }
    : undefined;
  if (!backup) {
    mark?.("checkpoint_start");
    await checkpoint.flush();
    mark?.("checkpoint_done");
    ctx.state.terminalCheckpointComplete = true;
  }

  const { blocks: replyBlocks, text, silentEnd, explicitSilence } = await finalReply(ctx);
  if (!(await renewRunLease(deps, runId, ctx.workerId, ctx.fence))) return;
  const botMessageOutcome =
    run.trigger === "bot_message"
      ? botMessageOutcomeFromMidTurn(text, reply.midTurnUserTexts)
      : null;
  // A request's answer goes to the bot that asked, and the user reads it through that bot. Once
  // it is delivered, the chat keeps only the work; an answer that cannot be delivered stays.
  const quietBlocks =
    botMessageOutcome?.intent === "result" &&
    !reply.publishedMidTurnUserMessage &&
    thread.botId === bot.id
      ? quietDelegatedReplyBlocks(replyBlocks)
      : undefined;
  const quietReturn = quietBlocks
    ? await returnDelegatedReplyQuietly(
        deps,
        run,
        { id: bot.id, name: bot.name },
        botMessageOutcome?.text ?? "",
      ).catch((error) => {
        getLogger().error("quiet bot message result return", error);
        return "undelivered" as const;
      })
    : "skipped";
  const blocks =
    quietBlocks && quietReturn === "sent"
      ? quietBlocks
      : await quietPeerUpdateBlocks(ctx, replyBlocks);
  const visibleBlocks =
    quietReturn === "undelivered"
      ? blocks.map((block) =>
          block.kind === "text" ? { ...block, peerInline: true as const } : block,
        )
      : blocks;
  // An answer that could not reach its requester is the only copy, so the user hears of it.
  const marksUnread =
    !silentEnd &&
    (!ctx.allowSilentEmptyRun || blocks.length > 0 || reply.publishedMidTurnUserMessage) &&
    completionMarksUnread(
      run.trigger,
      text,
      ctx.source.peerMessage?.repliesToRequest === true || quietReturn === "undelivered",
    );
  await ctx.settleRunningHelpers();
  const answeredMessageIds = await conversationRetentionMessages(ctx);
  const routineScript =
    ctx.state.routineScript && !containsSecret(ctx.state.routineScript, ctx.secrets)
      ? ctx.state.routineScript
      : undefined;
  const completed = await deps.events.finalizeRun({
    spaceId: run.spaceId,
    threadId: thread.id,
    botId: bot.id,
    runId,
    taskId: run.taskId,
    attemptId: ctx.attempt.id,
    leaseOwner: ctx.workerId,
    leaseFence: ctx.fence,
    outcome: "completed",
    blocks: visibleBlocks,
    explicitSilence,
    ...(backup && { enqueueWorkspaceSave: (tx) => deps.jobs.enqueueIn(tx, backup) }),
    ...(routineScript ? { routineScript } : {}),
    routineItemNotes: ctx.state.routineItemNotes?.filter(
      ({ key }) => !containsSecret(key, ctx.secrets),
    ),
    markUnread: marksUnread,
    // Replay checks ownership against the visible history before using the transcript.
    ...(reply.transcript && blocks.length > 0
      ? { transcript: keptTurnTranscript(reply.transcript, ctx.secrets) }
      : {}),
  });
  if (!completed) return;
  ctx.stopHeartbeatAfterCompletion();
  ctx.state.terminalCheckpointComplete = true;
  if (routineScript) getLogger().info("routine.script_saved", { runId });
  async function saveWorkspace() {
    if (!backup) return;
    mark?.("checkpoint_start");
    const saved = await bestEffort("run.save_after_reply", checkpoint.flush());
    mark?.("checkpoint_done");
    if (saved) await deps.jobs.cancel(backup.replaceKey);
    else await deps.jobs.enqueue({ ...backup, availableAt: new Date() });
  }
  // The fenced reply transaction owns the retry if this process stops mid-export.
  if (backup) void bestEffort("run.retire_workspace_save", saveWorkspace());
  if (run.trigger === "routine" && run.routineId) {
    await clearRoutineBackoff(deps, { routineId: run.routineId, userId: run.userId });
    await deleteSpentRoutine(deps, {
      spaceId: run.spaceId,
      routineId: run.routineId,
      userId: run.userId,
    });
  }
  const { screenRelease } = ctx.state.computerUse;
  if (screenRelease) screenRelease.keepWarm = true;
  await enqueueSteeringContinuation(deps, completed.continuationRunId);
  if (botMessageOutcome) {
    // Prefer the final reply. If the turn only posted mid-turn progress, return that
    // text explicitly as status. Delivery uses a stable auto-outcome key; mark
    // botOutcomeReturnedAt only after a successful (or intentionally skipped) return
    // so a crash or failed delivery stays visible to the reconciler.
    await returnBotMessageOutcome(
      deps,
      { ...run, sourceMessageId: run.sourceMessageId },
      { id: bot.id, name: bot.name },
      botMessageOutcome.text,
      botMessageOutcome.intent,
    ).catch((error) => getLogger().error("bot message result return", error));
  }
  if (run.trigger === BACKGROUND_HELPER_TRIGGER) {
    await returnHelperOutcome(deps, run, { status: "completed", text }).catch((error) =>
      getLogger().error("background helper result return", error),
    );
  }
  const notifyBody = completionNotificationPreview(text);
  // Agent-to-agent work the chat stays read for is not news to the user either.
  if (
    runSendsFinishNotification(run.trigger) &&
    marksUnread &&
    notifyBody &&
    !completed.continuationRunId
  ) {
    await notifyRun(deps, run, {
      kind: "completion",
      title: `${displayName(bot.name, "Bot")} finished`,
      body: notifyBody,
      ...(text && completed.messageId ? { messageId: completed.messageId } : {}),
      botId: bot.id,
      threadId: thread.id,
      runId: run.id,
    });
  }
  await enqueueConversationRetention(ctx, answeredMessageIds);
  await enqueueHistoryCompaction(ctx);
}

/**
 * A teammate's update ends quiet in the bot's own chat: nobody waits for the turn, so its written
 * reply folds under the run's work. A turn that turned to the user, or whose reply holds a file,
 * an image or a card, keeps the reply as it is.
 */
async function quietPeerUpdateBlocks(
  ctx: RunContext,
  blocks: MessageBlock[],
): Promise<MessageBlock[]> {
  const { deps, run, bot, thread } = ctx;
  const peer = ctx.source.peerMessage;
  if (
    run.trigger !== "bot_message" ||
    !peer ||
    !isQuietPeerUpdate(peer.intent, peer.repliesToRequest === true) ||
    ctx.state.reply.publishedMidTurnUserMessage ||
    thread.botId !== bot.id ||
    blocks.length === 0
  )
    return blocks;
  const folded = foldedPeerUpdateBlocks(blocks);
  if (!folded) return blocks;
  const quiet = await peerUpdateEndsQuietly(deps.prisma, run).catch((error) => {
    getLogger().error("quiet bot message update", error);
    return false;
  });
  return quiet ? folded : blocks;
}

/** A scripted runtime's turns carry the files and memory it writes. */
async function applyScriptedTurns(ctx: RunContext) {
  const { deps, run, runId, bot, thread, context } = ctx;
  for (const turn of isStrategicInitiativeRun(run) ? [] : (ctx.script ?? [])) {
    for (const file of ctx.computer.available ? (turn.files ?? []) : []) {
      ctx.computer.checkpoint.markDirty();
      await deps.sandbox.writeFile(
        await ctx.computer.get("script"),
        {
          path: resolveBotWorkspacePath(ctx.computer.mode, bot.id, file.path),
          content: new TextEncoder().encode(file.content),
        },
        context,
      );
    }
    for (const mem of turn.memory ?? []) {
      await deps.memory.commit(
        {
          scope: mem.scope,
          botId: mem.scope === "bot" ? bot.id : undefined,
          path: mem.path,
          content: mem.content,
          sourceRunId: runId,
          sourceThreadId: thread.id,
        },
        context,
      );
      await deps.events.append({
        spaceId: run.spaceId,
        threadId: thread.id,
        botId: bot.id,
        type: "memory.revised",
        runId,
        payload: { path: mem.path, scope: mem.scope },
      });
    }
  }
}

/** The reply the run finalizes with, after silence, fallbacks and redaction. */
async function finalReply(ctx: RunContext) {
  const { run } = ctx;
  const { reply } = ctx.state;
  // Preserve the last held-back preview as a normal final reply when the
  // model supplies none, unless it chose silence or its last interim message already says it.
  // Persisting peer results here also lets outcome delivery retry after completion.
  recordExplicitNoResponse(reply, reply.lastDiscardedMidTurnNarration);
  // When nothing follows the last step, the notes since the last interim message are the reply.
  // Messages mode keeps only the latest one; the earlier ones were private working.
  const fallbackNotes =
    ctx.replyMode === "messages" ? reply.workingNotes.slice(-1) : reply.workingNotes;
  if (
    !isBackgroundRunTrigger(run.trigger) &&
    !ctx.state.handedOff &&
    !reply.explicitNoResponse &&
    reply.workingNotes.length > 0 &&
    !reply.textSinceLastStep.trim()
  ) {
    flushPendingTools(reply);
    reply.messageSegments = withoutLastToolStepNotes(reply.messageSegments, fallbackNotes.length);
    const notes = fallbackNotes.join("\n\n");
    const separator = assistantTurnSeparator(reply.assembled, notes);
    reply.assembled += separator + notes;
    reply.currentTextSegment += separator + notes;
  }
  // Runs that hold their narration back keep only the last held-back preview.
  if (
    !isBackgroundRunTrigger(run.trigger) &&
    !ctx.state.handedOff &&
    !reply.explicitNoResponse &&
    !reply.assembled.trim() &&
    reply.lastDiscardedMidTurnNarration &&
    reply.midTurnUserTexts.at(-1) !== reply.lastDiscardedMidTurnNarration
  ) {
    reply.assembled = reply.lastDiscardedMidTurnNarration;
    reply.currentTextSegment = reply.assembled;
  }
  // A messages-mode reply that only repeats the person's latest message from this run adds nothing,
  // unless it answers a message they sent since.
  if (
    ctx.replyMode === "messages" &&
    !reply.steeringReplyPending &&
    reply.assembled.trim() === reply.midTurnUserTexts.at(-1)
  ) {
    reply.assembled = "";
    reply.currentTextSegment = "";
    reply.messageSegments = reply.messageSegments.filter((block) => block.kind !== "text");
  }
  flushPendingTools(reply);
  await saveLatestStepScreenshot(ctx);
  reply.messageSegments = withReplyToolOutcomes(reply);
  // Silent-allowed runs can choose an explicit NO_RESPONSE or finish empty.
  // Other runs still drop a stray sentinel at the edges of a real reply.
  // A member a group message named nobody for may end silently with the sentinel, a placeholder
  // such as a lone dot, or nothing at all, as long as it did no work: tool steps or a posted
  // message are still shown.
  // A bot whose owner opted it into messages mode (`bot.replyMode === "messages"`, distinct from
  // the per-run `ctx.replyMode`) may end a confirmed peer result, status, or FYI that answers its
  // own request silently on an exact NO_RESPONSE when the run did no tool work and has not
  // interacted with the user. Default chat-mode bots never suppress confirmed request replies, so
  // peer content cannot steer a normal bot into hiding an answer the owner asked for.
  const groupSilentEnd =
    ctx.groupReplyOptional &&
    !ctx.allowSilentEmptyRun &&
    (isNoResponseReply(reply.assembled, reply.messageSegments) ||
      isPlaceholderReply(reply.assembled, reply.messageSegments) ||
      !(reply.assembled.trim() || reply.messageSegments.length)) &&
    !reply.publishedMidTurnUserMessage &&
    !reply.publishedTerminalSubagent &&
    reply.messageSegments.every((block) => block.kind === "text") &&
    (await groupSilenceStillAllowed(ctx));
  const peer = ctx.source.peerMessage;
  const peerSilentEnd =
    run.trigger === "bot_message" &&
    ctx.bot.replyMode === "messages" &&
    !ctx.allowSilentEmptyRun &&
    !ctx.groupReplyOptional &&
    peer?.confirmedRequestReply === true &&
    isQuietPeerUpdate(peer.intent, false) &&
    isNoResponseReply(reply.assembled, reply.messageSegments) &&
    !reply.publishedMidTurnUserMessage &&
    !reply.publishedTerminalSubagent &&
    !reply.steeringReplyPending &&
    reply.messageSegments.every((block) => block.kind === "text") &&
    !(await hasEarlierBotMessage(ctx));
  const silentEnd = groupSilentEnd || peerSilentEnd;
  const answeredByBroadcast =
    Boolean(ctx.state.teamChatBroadcastSent) ||
    (!ctx.allowSilentEmptyRun &&
      !ctx.groupReplyOptional &&
      run.trigger === "messaging" &&
      isNoResponseReply(reply.assembled, reply.messageSegments) &&
      (await broadcastSentEarlier(ctx)));
  const peerNeedsAnswer =
    !ctx.allowSilentEmptyRun &&
    !ctx.groupReplyOptional &&
    (ctx.source.peerMessage?.intent === "request" ||
      ctx.source.peerMessage?.intent === "question") &&
    !reply.publishedMidTurnUserMessage;
  const silentReply = silentEnd
    ? { assembled: "", blocks: [] }
    : peerNeedsAnswer
      ? peerReplyWithoutSentinel(reply.assembled, reply.messageSegments)
      : stripNoResponseReply(reply.assembled, reply.messageSegments);
  let completionBlocks = silentReply.blocks;
  if (!silentReply.assembled || isBackgroundRunTrigger(run.trigger)) {
    // Mid-turn progress already posted durable chat messages; skip the empty
    // "…" fallback so we do not add a junk final bubble.
    completionBlocks = completionMessageSegments(completionBlocks, {
      allowSilentEmpty:
        ctx.allowSilentEmptyRun ||
        reply.publishedMidTurnUserMessage ||
        silentEnd ||
        answeredByBroadcast,
      emptyResponseText: ctx.emptyResponseText,
      suppressOutput: ctx.state.handedOff || isBackgroundRunTrigger(run.trigger),
      skipEmptyFallback:
        reply.publishedTerminalSubagent || reply.publishedMidTurnUserMessage || answeredByBroadcast,
    });
  }
  const blocks = ctx.state.handedOff
    ? []
    : finalBlocksAfterMidTurnProgress(
        redactBlocks(completionBlocks, ctx.secrets),
        reply.publishedMidTurnUserMessage || runAllowsSilentEmpty(run.trigger),
      );
  const text = ctx.state.handedOff
    ? ""
    : redactSecrets(completionNotificationBody(silentReply.assembled, blocks), ctx.secrets);
  if (containsSecret(text, ctx.secrets)) {
    throw new Error("refusing to persist a secret in the thread");
  }
  // Tool steps succeeded and the only completion text is the synthetic
  // empty notice. That is a missed final answer or a swallowed provider
  // failure, not a successful delegated summary.
  if (
    !ctx.state.handedOff &&
    !silentReply.assembled.trim() &&
    emptyDelegatedToolTurnShouldFail(completionBlocks)
  ) {
    throw new Error(TOOL_STEPS_WITHOUT_RESPONSE);
  }
  // The sentinel itself is stripped before delivery can read the saved messages.
  const explicitSilence = reply.explicitNoResponse && !silentReply.assembled.trim();
  return { blocks, text, silentEnd, explicitSilence };
}

// Last, and never fatal: the run is already finalized, so a failure here must not reach
// the failure path, where a second finalizeRun would match no rows and silently
// skip the completion notification.
async function enqueueHistoryCompaction(ctx: RunContext) {
  const { deps, run, thread } = ctx;
  try {
    const updatedThread = await deps.prisma.thread.findUniqueOrThrow({
      where: { id: thread.id },
      select: {
        nextMessageSeq: true,
        historyCompactedUpToSeq: true,
      },
    });
    if (
      (deps.contextStrategy ?? DEFAULT_CONTEXT_STRATEGY) === "current" &&
      shouldEnqueueCompaction(
        updatedThread.nextMessageSeq,
        updatedThread.historyCompactedUpToSeq,
        HISTORY_WINDOW_SIZE,
        COMPACTION_BATCH_SIZE,
      )
    ) {
      const job = historyCompactJob(thread.id, run.userId, run.id);
      // A split turn can compact only the prefix before its deliveries.
      await deps.jobs.enqueue(
        ctx.source.firstSiblingSeq == null ? job : { ...job, keepExisting: true },
      );
    }
  } catch (error) {
    getLogger().error("history.compact enqueue failed", error);
  }
}

/** An earlier attempt of this run, before a restart, shared its answer to the channel. */
async function broadcastSentEarlier(ctx: RunContext): Promise<boolean> {
  const sent = await ctx.deps.prisma.externalEffect.count({
    where: {
      runId: ctx.runId,
      kind: BROADCAST_TEAM_CHAT_REPLY,
      status: "completed",
      result: { path: ["ok"], equals: true },
    },
  });
  return sent > 0;
}
