import type { AgentRuntimeEvent } from "@rakazo/adapter-kit";
import {
  createStreamingRedactor,
  isBackgroundRunTrigger,
  redactSecrets,
  redactSecretsAfter,
} from "@rakazo/core";
import { RunHistoryWriteError, recordUsage, runLeaseTopic } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { isStrategicInitiativeRun } from "../../routines/strategic-initiative.js";
import { withRuntimeCleanup } from "../../runtime/runtime-stream.js";
import { snapshotReply } from "../assembly/reply-snapshot.js";
import { handbackSaveTarget, workspaceSaveTarget } from "../assembly/run-computer.js";
import type { RunContext } from "../assembly/run-context.js";
import { saveTurnCheckpoint, saveTurnForHandback } from "../assembly/run-context.js";
import { publishMessage } from "../assembly/run-messages.js";
import { isExactNoResponse } from "../assembly/silent-reply.js";
import { requeueComputerRun, requeueInterruptedRun } from "../lifecycle/run-lifecycle.js";
import { subagentMarksUnread } from "../lifecycle/run-notifications.js";
import {
  canPublishDurableNarration,
  flushProgress,
  holdsTransientProgress,
  isSilentEnding,
  mayBeSilentEnding,
  narrationBecomesMessages,
  publishInterimMessage,
  publishMidTurnNarration,
  recordExplicitNoResponse,
  showNarrationStatus,
  tryFlushPendingTools,
} from "../lifecycle/run-progress.js";
import {
  assistantTurnSeparator,
  extractNarrationText,
  STEERING_RESET_MIN_GAP_MS,
  STEERING_RESETS_MAX_PER_RUN,
  USER_PROGRESS_MESSAGE_MAX_LENGTH,
} from "../lifecycle/user-progress.js";
import { pauseForAnswer, pauseForTakeover } from "./run-turn-pause.js";
import { onToolCalled } from "./run-turn-tools.js";
import { takeoverCheckpointOf } from "./takeover-resume.js";
import { emptyToolLoopWindow, steerToolLoopWindow } from "./tool-loop.js";

export type RuntimeEvent<T extends AgentRuntimeEvent["type"]> = Extract<
  AgentRuntimeEvent,
  { type: T }
>;

/**
 * Stream the runtime's events into the thread. Returns true when the attempt stopped before
 * the turn ended: it paused for an answer, approval or takeover, lost its lease, or was
 * stopped by the tool loop guard.
 */
export async function consumeRunEvents(
  ctx: RunContext,
  events: AsyncIterable<AgentRuntimeEvent>,
): Promise<boolean> {
  const { deps, run, runId, bot } = ctx;
  const { reply } = ctx.state;
  const heldTurn: HeldSilentTurn = { active: true, separator: "", text: "" };
  let thinking = false;
  let thinkingSecretsCount = ctx.secrets.length;
  let thinkingRedactor = createStreamingRedactor(ctx.secrets);
  let pendingThinking = "";
  let lastThinkingAt = 0;
  const syncThinkingRedactor = () => {
    if (ctx.secrets.length === thinkingSecretsCount) return;
    pendingThinking = redactSecrets(pendingThinking + thinkingRedactor.finish(), ctx.secrets);
    thinkingSecretsCount = ctx.secrets.length;
    thinkingRedactor = createStreamingRedactor(ctx.secrets);
  };
  const flushThinking = async (finish = false) => {
    syncThinkingRedactor();
    if (finish) pendingThinking += thinkingRedactor.finish();
    if (!pendingThinking) return;
    const delta = pendingThinking;
    pendingThinking = "";
    lastThinkingAt = Date.now();
    if (
      ctx.scripted ||
      holdsTransientProgress(ctx) ||
      ctx.groupReplyOptional ||
      ctx.allowSilentEmptyRun
    )
      return;
    try {
      await deps.events.append({
        spaceId: run.spaceId,
        threadId: ctx.thread.id,
        botId: bot.id,
        type: "thread.progress",
        runId,
        lease: { owner: ctx.workerId, fence: ctx.fence },
        payload: { thinkingDelta: delta },
      });
    } catch (error) {
      if (!(error instanceof RunHistoryWriteError)) throw error;
    }
  };
  const publishThinking = async (active: boolean) => {
    if (thinking === active) return;
    thinking = active;
    if (ctx.scripted || isBackgroundRunTrigger(run.trigger)) return;
    try {
      await deps.events.append({
        spaceId: run.spaceId,
        threadId: run.threadId,
        botId: bot.id,
        runId,
        type: "thread.meta",
        lease: { owner: ctx.workerId, fence: ctx.fence },
        payload: { activity: { thinking: active } },
      });
    } catch (error) {
      // Cancellation and a superseded attempt own their subsequent lifecycle.
      // A stale marker must never override the current worker's state.
      if (!(error instanceof RunHistoryWriteError)) throw error;
    }
  };
  // A quiet model call or a long tool streams no events, so Stop would otherwise go unseen
  // until the next event or heartbeat.
  let watching = true;
  const watch = watchRunLease(ctx, () => watching);
  try {
    for await (const event of withRuntimeCleanup(events, ctx.toolAbortController)) {
      if (ctx.state.approval.pausePending) return true;
      if (!ctx.state.lease.valid) return true;

      if (
        isStrategicInitiativeRun(run) &&
        (event.type === "takeover" || event.type === "subagent")
      ) {
        throw new Error("Daily check-ins cannot start a computer or helper.");
      }
      if (event.type === "thinking") {
        if (!event.active) await flushThinking(true);
        await publishThinking(event.active);
        continue;
      }
      if (event.type === "thinking_delta") {
        if (event.text) {
          syncThinkingRedactor();
          pendingThinking += thinkingRedactor.push(event.text);
          if (Date.now() - lastThinkingAt >= 250) await flushThinking();
        }
        continue;
      }
      if (
        (event.type === "text" && event.text.length > 0) ||
        event.type === "tool" ||
        (event.type === "progress" && !(event.modelRetry && !event.text)) ||
        event.type === "ask" ||
        event.type === "takeover" ||
        event.type === "turn" ||
        event.type === "done"
      ) {
        await flushThinking(true);
        await publishThinking(false);
      }

      // Check complete assistant turns so split sentinel chunks are recognized
      // without treating a partial identifier (NO_RESPONSE_POLICY) as silence.
      if (event.type === "tool" || event.type === "takeover") {
        recordExplicitNoResponse(reply, reply.assistantTurnText);
        if (event.type === "takeover") reply.assistantTurnText = "";
      }
      if (event.type === "text") {
        await streamText(ctx, event, heldTurn);
      } else if (event.type === "turn") {
        settleHeldTurn(ctx, heldTurn, true);
        resetHeldTurn(reply, heldTurn);
        reply.assistantTurnBreakPending = true;
      } else if (event.type === "steered") {
        settleHeldTurn(ctx, heldTurn, true);
        await onSteered(ctx, event);
        resetHeldTurn(reply, heldTurn);
      } else if (event.type === "progress") {
        await streamProgress(ctx, event);
      } else if (event.type === "ask") {
        settleHeldTurn(ctx, heldTurn, true);
        await pauseForAnswer(ctx, event);
        return true;
      } else if (event.type === "takeover") {
        settleHeldTurn(ctx, heldTurn, true);
        await pauseForTakeover(ctx, event);
        return true;
      } else if (event.type === "tool") {
        settleHeldTurn(ctx, heldTurn, true);
        if (await onToolCalled(ctx, event)) return true;
        resetHeldTurn(reply, heldTurn);
      } else if (event.type === "checkpoint" && event.resume) {
        await bestEffort("run.step_checkpoint", saveCompletedStep(ctx, event.blob));
        event.resume();
      } else if (event.type === "yielded") {
        const ended = await handBackBetweenSteps(ctx, event.checkpoint, event.retryAt);
        event.answer(ended);
        if (ended) return true;
      } else if (event.type === "subagent") {
        await publishSubagent(ctx, event);
      } else if (event.type === "usage" && !event.accounted) {
        await recordUsage(deps.prisma, event, {
          spaceId: run.spaceId,
          botId: bot.id,
          userId: run.userId,
          runId,
          parentRunId: runId,
          operationId: runId,
        });
      } else if (event.type === "done") {
        settleHeldTurn(ctx, heldTurn, false);
        recordExplicitNoResponse(reply, event.text ?? "");
        if (!reply.assembled && event.text) {
          if (reply.publishedMidTurnUserMessage || reply.discardedMidTurnNarration) {
            // Mid-turn narration was already published or discarded (routines).
            // Post-tool finals are streamed into assembled; do not restore
            // cumulative done.text (clamp/redaction make substring stripping brittle).
          } else {
            reply.assembled = event.text;
            reply.currentTextSegment += event.text;
          }
        }
      }
    }
    return false;
  } finally {
    watching = false;
    await watch.stop();
    // Run completion clears thinking too; never let this replace the turn's own outcome.
    await publishThinking(false).catch(() => {});
  }
}

/** Without a database-backed signal, such as on an embedded database, a turn looks this often. */
const UNSIGNALLED_LEASE_CHECK_MS = 1_000;

/**
 * Look at the run whenever the database signals a change to its status, lease or takeover,
 * and once right after listening so a change made before then is not missed. A lost lease
 * aborts the turn. The heartbeat stays the backup when a signal could not arrive.
 */
function watchRunLease(ctx: RunContext, active: () => boolean) {
  const { realtime } = ctx.deps;
  let checking = false;
  let again = false;
  const check = () => {
    if (!active()) return;
    if (checking) {
      again = true;
      return;
    }
    checking = true;
    void bestEffort(
      "check run lease",
      runLeaseLost(ctx, active).then((lost) => {
        // A read still in flight when the turn ended must not cancel the work that follows it.
        if (lost && active()) ctx.abortController.abort();
      }),
    ).finally(() => {
      checking = false;
      if (again) {
        again = false;
        check();
      }
    });
  };
  const subscribed = realtime
    ? bestEffort(
        "watch run lease",
        realtime.subscribe(runLeaseTopic(ctx.runId), check).then((unsubscribe) => {
          check();
          return unsubscribe;
        }),
      )
    : Promise.resolve(undefined);
  const backup = realtime?.describe().capabilities.distributed
    ? undefined
    : setInterval(check, UNSIGNALLED_LEASE_CHECK_MS);
  backup?.unref?.();
  return {
    async stop() {
      clearInterval(backup);
      await (await subscribed)?.();
    },
  };
}

/** Whether the run is no longer this attempt's: cancelled, released, or its takeover ended. */
async function runLeaseLost(ctx: RunContext, active = () => true) {
  const { deps, runId, workerId, fence } = ctx;
  const { lease } = ctx.state;
  const still = await deps.prisma.run.findUnique({
    where: { id: runId },
    select: { status: true, leaseOwner: true, leaseFence: true, checkpoint: true },
  });
  if (!active()) return false;
  if (!still || still.status === "cancelled" || still.leaseOwner !== workerId) {
    lease.valid = false;
    return true;
  }
  if (still.leaseFence !== fence) {
    // A newer attempt of this run recovered it in this process (same worker, new
    // fence): only this attempt's writes must stop, the run's state stays.
    lease.valid = false;
    return true;
  }
  const releasedHold = takeoverCheckpointOf(still.checkpoint);
  if (ctx.computer.heldForTakeover && releasedHold) {
    await requeueComputerRun(deps, runId, workerId, fence, releasedHold, false);
    lease.valid = false;
    if (active()) ctx.abortController.abort();
    return true;
  }
  return false;
}

type HeldSilentTurn = {
  active: boolean;
  separator: string;
  text: string;
};

function resetHeldTurn(reply: RunContext["state"]["reply"], held: HeldSilentTurn) {
  reply.assistantTurnText = "";
  held.active = true;
  held.separator = "";
  held.text = "";
}

function releaseHeldTurn(reply: RunContext["state"]["reply"], held: HeldSilentTurn) {
  if (!held.active) return;
  held.active = false;
  if (held.text) reply.pendingProgress += reply.redactor.push(held.text, held.separator);
  held.separator = "";
  held.text = "";
}

/**
 * Resolves a turn that was held out of live progress while it could still become a silent
 * sentinel. Exact NO_RESPONSE turns never enter the streaming redactor or live progress and are
 * stripped from the reply buffers at mid-run boundaries; legitimate short answers (like "NO")
 * release normally.
 */
function settleHeldTurn(ctx: RunContext, held: HeldSilentTurn, stripFromReply: boolean) {
  const { reply } = ctx.state;
  if (!held.active) return;
  if (!held.text) {
    held.separator = "";
    return;
  }
  if (isExactNoResponse(held.text)) {
    recordExplicitNoResponse(reply, held.text);
    if (stripFromReply) {
      const added = held.separator + held.text;
      if (reply.assembled.endsWith(added)) {
        reply.assembled = reply.assembled.slice(0, -added.length);
      }
      if (reply.currentTextSegment.endsWith(added)) {
        reply.currentTextSegment = reply.currentTextSegment.slice(0, -added.length);
      }
      if (held.separator) reply.assistantTurnBreakPending = true;
    }
    held.separator = "";
    held.text = "";
    return;
  }
  if (isSilentEnding(ctx, held.text)) {
    held.separator = "";
    held.text = "";
    return;
  }
  releaseHeldTurn(reply, held);
}

async function streamText(ctx: RunContext, event: RuntimeEvent<"text">, held: HeldSilentTurn) {
  const { reply } = ctx.state;
  reply.assistantTurnText += event.text;
  if (event.text) reply.narrationStatus = undefined;
  reply.textSinceLastStep += event.text;
  let separator = "";
  if (reply.assistantTurnBreakPending && event.text) {
    reply.assistantTurnBreakPending = false;
    separator = assistantTurnSeparator(reply.assembled, event.text);
    if (separator) {
      reply.assembled += separator;
      reply.currentTextSegment += separator;
    }
  }
  reply.assembled += event.text;
  reply.currentTextSegment += event.text;
  ctx.state.toolCallStreak = { key: undefined, count: 0 };
  tryFlushPendingTools(reply);
  if (held.active) {
    held.separator += separator;
    held.text += event.text;
    if (mayBeSilentEnding(ctx, reply.assistantTurnText)) return;
    releaseHeldTurn(reply, held);
  } else {
    reply.pendingProgress += reply.redactor.push(event.text, separator);
  }
  const now = Date.now();
  if (!ctx.scripted && reply.pendingProgress && now - reply.lastProgressAt >= 250) {
    await flushProgress(ctx);
  }
}

async function streamProgress(ctx: RunContext, event: RuntimeEvent<"progress">) {
  const { deps, run, runId, bot, thread } = ctx;
  const { reply } = ctx.state;
  // Tool status lines are not the model writing.
  if (!event.activity) ctx.state.toolCallStreak = { key: undefined, count: 0 };
  if (holdsTransientProgress(ctx)) return;
  // The bot's own note stays the working line until it writes again.
  if (event.activity && reply.narrationStatus && !event.modelRetry) return;
  const text = event.modelRetry && !event.text ? (reply.narrationStatus ?? "") : event.text;
  // Publish batched text before the status and remember it for subsequent deltas.
  await flushProgress(ctx);
  await deps.events.append({
    spaceId: run.spaceId,
    threadId: thread.id,
    botId: bot.id,
    type: "thread.progress",
    runId,
    payload: {
      text: redactSecrets(text, ctx.secrets),
      ...(event.activity ? { activity: true } : {}),
      ...(event.modelRetry && event.text ? { modelRetry: true } : {}),
    },
  });
}

/**
 * The run's person wrote while the bot worked: the next note may answer them at once, each time.
 * The budget restart for unprompted updates stays capped. Webhooks, external chats and other
 * members stay on the normal budget.
 */
async function onSteered(ctx: RunContext, event: RuntimeEvent<"steered">) {
  const { reply } = ctx.state;
  reply.assistantTurnBreakPending = true;
  if (ctx.replyMode === "messages") {
    await flushProgress(ctx);
    await showNarrationStatus(ctx, await publishMidTurnNarration(ctx));
  }
  if (!event.fromRunUser) return;
  ctx.state.toolLoopWindow = steerToolLoopWindow(ctx.state.toolLoopWindow ?? emptyToolLoopWindow());
  const now = Date.now();
  if (
    reply.steeringResets >= STEERING_RESETS_MAX_PER_RUN ||
    now - reply.lastSteeringResetAt < STEERING_RESET_MIN_GAP_MS
  ) {
    // What the bot wrote before may still use an earlier message's allowance. If it can't be
    // posted now, it stays in the reply.
    await flushProgress(ctx);
    const before = extractNarrationText(reply.messageSegments, reply.currentTextSegment).text;
    const text = redactSecretsAfter(reply.narrationSoFar, before, ctx.secrets).trim();
    if (
      text &&
      text.length <= USER_PROGRESS_MESSAGE_MAX_LENGTH &&
      canPublishDurableNarration(ctx) &&
      !isSilentEnding(ctx, text)
    )
      await publishMidTurnNarration(ctx);
    reply.steeringReplyPending = true;
    return;
  }
  reply.steeringResets += 1;
  reply.lastSteeringResetAt = now;
  await flushProgress(ctx);
  const before = extractNarrationText(reply.messageSegments, reply.currentTextSegment);
  const text = redactSecretsAfter(reply.narrationSoFar, before.text, ctx.secrets).trim();
  if (text && narrationBecomesMessages(ctx) && !isSilentEnding(ctx, text)) {
    reply.narrationSoFar += before.text;
    reply.messageSegments = before.remaining;
    reply.currentTextSegment = "";
    reply.workingNotes.length = 0;
    reply.assembled = "";
    reply.hasStreamedText = false;
    reply.pendingProgress = "";
    reply.redactor.skip();
    await publishInterimMessage(ctx, text);
  }
  reply.progressBudgetStart = reply.midTurnProgressCount;
  reply.turnStartedAtMs = now;
  reply.steeringReplyPending = true;
  reply.narrationStatus = undefined;
}

async function saveCompletedStep(ctx: RunContext, checkpoint: string) {
  const { lazy, stored, checkpoint: workspace } = ctx.computer;
  // A failed computer start has its own checkpoint, before the call that must retry.
  if (lazy.failed) return;
  // A step doesn't flush the workspace. A replacement must save the same guest even
  // when idle sleep is off and the rest of the turn never touches the computer.
  let target: string | undefined;
  if (workspace.hasLocalChanges()) {
    if (!lazy.ready) return;
    target = workspaceSaveTarget(stored.id, lazy.ready);
  }
  await saveTurnCheckpoint(ctx, checkpoint, snapshotReply(ctx.state.reply), target);
}

/**
 * The process is stopping and the turn finished a step: keep its narration, save the turn and
 * queue the run, so another process resumes with the next model call instead of repeating one.
 * Returns whether the turn ends here; when any part fails the turn goes on in this process, and
 * the shutdown path hands it back if it is still running at the drain limit.
 */
async function handBackBetweenSteps(
  ctx: RunContext,
  checkpoint: string,
  retryAt?: number,
): Promise<boolean> {
  const { deps, runId, workerId, fence } = ctx;
  const ended = await bestEffort(
    "run.hand_back",
    (async () => {
      if (!retryAt) await publishMidTurnNarration(ctx);
      // A draining worker may have only seconds left. Hand off the save with the
      // transcript when the disk survives and idle sleep can still back it up.
      const ref = ctx.computer.lazy.ready;
      const draining = !retryAt && deps.stoppingSignal?.aborted;
      const inherited = draining ? ctx.computer.checkpoint.pendingTarget() : undefined;
      const target = draining ? await handbackSaveTarget(ctx) : undefined;
      await saveTurnForHandback(ctx, checkpoint, snapshotReply(ctx.state.reply), target);
      ctx.state.lease.handedBack = await requeueInterruptedRun(
        deps,
        runId,
        workerId,
        fence,
        retryAt ? new Date(retryAt) : undefined,
        retryAt ? { threadId: ctx.thread.id, bot: ctx.bot } : undefined,
        ctx.computer.heldForTakeover,
      );
      if (target && ctx.state.lease.handedBack)
        getLogger().info("computer.checkpoint_handed_off", {
          provider: ref?.kind ?? ctx.computer.stored.kind,
          inherited: Boolean(inherited),
          "computer.id": ctx.computer.stored.id,
        });
      return ctx.state.lease.handedBack;
    })(),
  );
  return ended ?? false;
}

async function publishSubagent(ctx: RunContext, event: RuntimeEvent<"subagent">) {
  const { deps, run, runId, bot, thread } = ctx;
  const { reply, runningHelpers } = ctx.state;
  const safeTask = redactSecrets(event.task, ctx.secrets);
  const safeProgress = event.progress ? redactSecrets(event.progress, ctx.secrets) : undefined;
  const safeResult = event.result ? redactSecrets(event.result, ctx.secrets) : undefined;
  await deps.events.append({
    spaceId: run.spaceId,
    threadId: thread.id,
    botId: bot.id,
    type: "thread.subagent",
    runId,
    payload: {
      agentId: event.agentId,
      name: event.name,
      task: safeTask,
      status: event.status,
      progress: safeProgress,
      result: safeResult,
    },
  });
  if (event.status === "running") {
    runningHelpers.set(event.agentId, {
      agentId: event.agentId,
      name: event.name,
      task: safeTask,
      status: event.status,
      progress: safeProgress,
    });
  } else {
    runningHelpers.delete(event.agentId);
  }
  if (event.status === "completed" || event.status === "failed") {
    const repliesToRequest = ctx.source.peerMessage?.repliesToRequest === true;
    reply.publishedTerminalSubagent ||= !subagentMarksUnread(
      run.trigger,
      event.status,
      repliesToRequest,
    );
    await publishMessage(
      deps,
      run,
      "bot",
      [
        {
          kind: "subagent",
          agentId: event.agentId,
          name: event.name,
          task: safeTask,
          status: event.status,
          progress: safeProgress,
          result: safeResult,
        },
      ],
      subagentMarksUnread(run.trigger, event.status, repliesToRequest),
    );
  }
}
