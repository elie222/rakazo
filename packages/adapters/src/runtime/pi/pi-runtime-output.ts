import type { Agent } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { ModelOutputError } from "@rakazo/adapter-kit";
import {
  MISSING_TOOL_FINAL_RESPONSE_ERROR,
  MODEL_OUTPUT_CUT_ERROR,
  MODEL_RETRY_ACTIVITY,
  modelFallbackFailure,
} from "@rakazo/core";
import { isTerminatingReplyResult, terminatingReplyText } from "../../approvals/approval-effect.js";
import {
  CUT_REPLY_CONTINUATION_PROMPT,
  cutReplyAtLimitPrompt,
  SILENT_ALLOWED_TOOL_CONTINUATION_PROMPT,
  SILENT_TOOL_CONTINUATION_PROMPT,
} from "../../runs/assembly/continuation.prompt.js";
import { withoutSavedToolEvidence } from "../../runs/turn/turn-checkpoint.js";
import type { RejectedProviderRequest } from "../provider-request-shape.js";
import { attachRejectedRequests } from "../provider-request-shape.js";
import { withModelServerCheck } from "./models/pi-model-server-check.js";
import {
  isTurnEndingAfterToolBatch,
  shouldRecordFinishedToolCall,
} from "./pi-runtime-checkpoint.js";
import {
  assistantText,
  messageHasToolCall,
  modelFailure,
  providerFailureText,
  sanitizeProviderError,
} from "./pi-runtime-errors.js";
import type { FallbackStreamState } from "./pi-runtime-fallback.js";
import {
  continuationRepeat,
  MAX_CONTINUATION_MARKER,
  MAX_CONTINUATION_OVERLAP,
  MAX_SELF_RECOVERIES_PER_RUN,
} from "./pi-runtime-fallback.js";
import { isHistoryReply } from "./pi-runtime-history.js";
import { modelTargetKey, sameModelTarget } from "./pi-runtime-models.js";
import { SkillNudgeTracker, steerSkillNudge, toolCallsRemain } from "./pi-runtime-skill-nudge.js";
import type { PiSessionHandle } from "./pi-session.js";
import type { agentToolDefinitions, ToolHost } from "./tools/pi-runtime-tools.js";
import {
  redactAskUserDetailInMessage,
  toolCallBudgetExceededMessage,
  WRAP_UP_STOPPED_NOTE,
} from "./tools/pi-runtime-tools.js";
import { describeToolActivity } from "./tools/tool-activity.js";

// Some OpenAI-compatible models return EOS immediately after a tool result
// instead of taking another assistant turn. A bounded internal follow-up keeps
// that provider quirk from making a long task look complete after one step.
const MAX_SILENT_TOOL_CONTINUATIONS = 3;

export function createTurnOutput(
  host: ToolHost,
  options: {
    quotaContinuation?: { text: string };
    nudges?: SkillNudgeTracker;
    skillToolsAvailable?: boolean;
  } = {},
) {
  const { request, queue, signal } = host;
  const {
    quotaContinuation,
    nudges = new SkillNudgeTracker(),
    skillToolsAvailable = false,
  } = options;
  const toolWorkRemains = () =>
    !request.allowSilentEmpty && toolCallsRemain(host.toolCallBudget, request.wrapUpAfterToolCalls);
  let streamed = quotaContinuation?.text ?? "";
  // A tool result that ended the turn carries the reply the user must still see.
  let terminatedReply: string | undefined;
  // Pi publishes parallel results into state only after the entire batch.
  // Retain completed siblings separately so a pause can include them now.
  const finishedCalls = new Map<string, Message>();
  let currentMessageStreamed = "";
  let lastAssistantText = quotaContinuation?.text ?? "";
  let assistantTextStart = 0;
  let toolCalls = 0;
  host.onScriptToolCall = (name, args, result, isError) =>
    nudges.completed(name, args, result, isError);
  let toolActivityShowing = false;
  const runningToolSteps = new Map<string, string>();
  let silentToolContinuations = 0;
  // A reply cut off by a dropped connection continues in the same bubble: no turn break,
  // and a continuation that starts by repeating the end of the cut text loses that repeat.
  let joinCutReply: { tail: string; held: string; requested: boolean } | undefined =
    quotaContinuation ? { tail: quotaContinuation.text, held: "", requested: false } : undefined;
  let retrying = false;
  const onRetrying = (active: boolean) => {
    // A resumed stream may repeat only the text already shown. Wait for the join
    // to release its buffered text before removing the retry indicator.
    if (retrying === active || (!active && joinCutReply)) return;
    retrying = active;
    queue.push({
      type: "progress",
      activity: true,
      modelRetry: true,
      text: active ? MODEL_RETRY_ACTIVITY : "",
    });
  };
  let limitContinuation: { tail: string; start: number } | undefined;
  let outputCutFailed = false;
  // What the last join dropped from the start of a continuation, which the completed
  // message still holds.
  let joinDropped = "";
  const releaseJoin = () => {
    if (!joinCutReply) return;
    const { tail, held, requested } = joinCutReply;
    joinCutReply = undefined;
    onRetrying(false);
    joinDropped = held.slice(0, continuationRepeat(tail, held, requested));
    const text = held.slice(joinDropped.length);
    if (!text) return;
    streamed += text;
    queue.push({ type: "text", text });
  };
  let toolWorkPendingFinal = false;
  // Text streamed before this point is tool-turn narration. Only text after
  // it counts as the final reply, including when the completed message omits it.
  let streamedBeforePendingFinal = 0;
  // Whether ending now would leave the user nothing: no text shown, no tools run, and the run
  // may not stay silent. Such a run answers with the empty-response text, so an empty model
  // reply is repeated first.
  const wouldEndEmpty = () => !request.allowSilentEmpty && toolCalls === 0 && !streamed.trim();

  function subscribe(
    agent: Agent,
    options: {
      stopThinking: () => void;
      piSession?: PiSessionHandle;
      toolsByAgentName: ReturnType<typeof agentToolDefinitions>;
      getFallbackState: () => FallbackStreamState;
    },
  ) {
    const { stopThinking, piSession, toolsByAgentName, getFallbackState } = options;
    agent.subscribe(async (event, turnSignal) => {
      if (event.type === "message_update") {
        const delta = event.assistantMessageEvent;
        if (
          (delta.type === "text_delta" ||
            delta.type === "thinking_delta" ||
            delta.type === "toolcall_delta") &&
          delta.delta
        ) {
          request.onResponseStage?.("first_delta");
          if (delta.type === "text_delta" && delta.delta.trim())
            request.onResponseStage?.("first_text");
        }
      }
      if (event.type === "tool_execution_end" && isTerminatingReplyResult(event.result)) {
        terminatedReply = terminatingReplyText(event.result) ?? terminatedReply;
      }
      if (event.type === "tool_execution_end") {
        nudges.ended(event.toolCallId, event.isError, event.result);
      }
      if (event.type === "tool_execution_end" && shouldRecordFinishedToolCall(event, turnSignal)) {
        finishedCalls.set(event.toolCallId, {
          role: "toolResult",
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          content: event.result.content,
          details: event.result.details,
          isError: event.isError,
          timestamp: Date.now(),
        });
      }
      if (event.type === "tool_execution_end" && runningToolSteps.has(event.toolCallId)) {
        const shown = [...runningToolSteps.keys()].at(-1) === event.toolCallId;
        runningToolSteps.delete(event.toolCallId);
        if (shown && toolActivityShowing) {
          const next = [...runningToolSteps.values()].at(-1) ?? "";
          toolActivityShowing = Boolean(next);
          queue.push({ type: "progress", text: next, activity: true });
        }
      }
      if (event.type === "message_end") {
        stopThinking();
        // Before any copy is kept: the recording below, and the checkpoint and provider
        // payloads that reuse this same message object.
        redactAskUserDetailInMessage(event.message, request.secrets);
        await piSession?.appendMessage(withoutSavedToolEvidence(event.message));
      }
      if (event.type === "tool_execution_start") {
        stopThinking();
        finishedCalls.delete(event.toolCallId);
        // Pi 1.6+ still emits start/end for trailing calls after abort so it can record
        // "Operation aborted"; skip activity and counting for calls that will not execute.
        const budget = host.toolCallBudget;
        if (turnSignal?.aborted || budget.exceeded) return;
        // A call past the limit is refused, not run.
        if (budget.limit > 0 && budget.count >= budget.limit) return;
        toolCalls += 1;
        nudges.started(event.toolCallId, event.toolName, event.args);
        const step = describeToolActivity(event.toolName, event.args, (name) =>
          toolsByAgentName.get(name),
        );
        runningToolSteps.delete(event.toolCallId);
        runningToolSteps.set(event.toolCallId, step);
        // Live activity feedback: without this the thread shows a bare
        // "working…" for the whole tool call with nothing actionable.
        toolActivityShowing = true;
        queue.push({ type: "progress", text: step, activity: true });
      }
      if (event.type === "message_start" && event.message.role === "assistant") {
        // The steered reminder reached this request, so it now counts.
        nudges.consumed();
        host.modelResponses = (host.modelResponses ?? 0) + 1;
        currentMessageStreamed = "";
        // A later assistant turn supersedes a terminating result's carried reply,
        // except the empty aborted message of a turn the result itself ended.
        if (event.message.stopReason !== "aborted") terminatedReply = undefined;
        if (!joinCutReply) {
          joinDropped = "";
          assistantTextStart = streamed.length;
        }
        // A later message (after a finished shell or steering, not only a tool call)
        // must not run its text straight on from the previous one.
        if (streamed && !joinCutReply) queue.push({ type: "turn" });
      }
      if (
        event.type === "message_update" &&
        event.assistantMessageEvent.type === "thinking_delta"
      ) {
        const delta = event.assistantMessageEvent.delta;
        if (delta) queue.push({ type: "thinking_delta", text: delta });
      }
      if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
        const delta = event.assistantMessageEvent.delta;
        if (delta) {
          if (toolActivityShowing) {
            // Real text replaces the activity line instead of appending to it.
            toolActivityShowing = false;
            queue.push({ type: "progress", text: "", activity: true });
          }
          currentMessageStreamed += delta;
          if (joinCutReply) {
            joinCutReply.held += delta;
            const decidable =
              Math.min(joinCutReply.tail.length, MAX_CONTINUATION_OVERLAP) +
              MAX_CONTINUATION_MARKER;
            if (joinCutReply.held.length > decidable) releaseJoin();
          } else {
            streamed += delta;
            queue.push({ type: "text", text: delta });
          }
        }
      }
      if (event.type === "turn_end") {
        const messageText = event.message.role === "assistant" ? assistantText(event.message) : "";
        const hasToolCalls = messageHasToolCall(event.message);
        const hasToolResults = event.toolResults.length > 0;

        // Text in a turn that also contains a tool call is narration, not a final
        // response. Keep the run alive until a later text-only turn answers the user.
        if (hasToolCalls && hasToolResults && !host.pausePending) {
          toolWorkPendingFinal = true;
          silentToolContinuations = 0;
          streamedBeforePendingFinal = streamed.length;
        } else if (toolWorkPendingFinal && !hasToolCalls && !hasToolResults) {
          const streamedFinal = streamed.slice(streamedBeforePendingFinal).trim();
          if (messageText.trim() || streamedFinal) {
            toolWorkPendingFinal = false;
            silentToolContinuations = 0;
            // A provider can put the answer only on the completed message after
            // narration already filled `streamed`, so message_end will not emit it.
            if (messageText.trim() && !streamedFinal) {
              streamed += messageText;
              queue.push({ type: "text", text: messageText });
            }
          } else if (
            // A provider failure is not an empty success. Do not schedule
            // another model turn that would hide the error.
            !providerFailureText(event.message) &&
            !host.pausePending &&
            silentToolContinuations < MAX_SILENT_TOOL_CONTINUATIONS
          ) {
            silentToolContinuations += 1;
            agent.followUp({
              role: "user",
              content: request.allowSilentEmpty
                ? SILENT_ALLOWED_TOOL_CONTINUATION_PROMPT
                : SILENT_TOOL_CONTINUATION_PROMPT,
              timestamp: Date.now(),
            });
          }
        }
        // The reminder lands in the next model request, while the work that produced the
        // procedure is still in context. A skill write restarts the count.
        if (
          hasToolResults &&
          !turnSignal?.aborted &&
          !joinCutReply &&
          toolWorkRemains() &&
          !providerFailureText(event.message) &&
          !isTurnEndingAfterToolBatch({
            pausePending: host.pausePending,
            terminatedReply,
            toolCallBudgetExceeded: host.toolCallBudget.exceeded,
          })
        ) {
          // Steering reaches the next request. A follow-up waits until the agent would
          // stop, which is too late for a run that still has tool work left.
          steerSkillNudge(agent, nudges, skillToolsAvailable);
        }
      }
      if (event.type === "message_end" && event.message.role === "assistant") {
        const text = assistantText(event.message);

        // The completed text can hold more of a continuation than arrived as deltas, so its
        // repeat of the cut reply is judged on all of it.
        if (
          joinCutReply &&
          !messageHasToolCall(event.message) &&
          text.startsWith(joinCutReply.held)
        ) {
          joinCutReply.held = text;
          currentMessageStreamed = text;
        }
        releaseJoin();
        const streamedThisMessage = currentMessageStreamed;
        currentMessageStreamed = "";
        const continued = streamedThisMessage.length > 0 && text.startsWith(streamedThisMessage);
        const textToEmit = continued ? text.slice(streamedThisMessage.length) : text;
        const sincePendingFinal = streamed.slice(streamedBeforePendingFinal);
        const alreadyEmitted =
          !continued && (streamedThisMessage.includes(text) || sincePendingFinal.endsWith(text));
        if (textToEmit && !messageHasToolCall(event.message) && !alreadyEmitted) {
          streamed += textToEmit;
          queue.push({ type: "text", text: textToEmit });
        } else if (text && !streamed) {
          streamed = text;
          queue.push({ type: "text", text });
        }
        lastAssistantText = streamed.slice(assistantTextStart);
        const fallbackState = getFallbackState();
        let cutBy = fallbackState.cutReplies?.get(event.message.content);
        let tail = text;
        // A normal stop only finishes the cut reply if the join added new text.
        if (
          limitContinuation &&
          !messageHasToolCall(event.message) &&
          event.message.stopReason === "stop" &&
          !streamed.slice(limitContinuation.start).trim() &&
          !cutBy
        ) {
          if (fallbackState.selfRecoveries >= MAX_SELF_RECOVERIES_PER_RUN) {
            outputCutFailed = true;
          } else {
            fallbackState.selfRecoveries += 1;
            cutBy = "limit";
            tail = limitContinuation.tail;
          }
        }
        limitContinuation = undefined;
        if (cutBy) {
          limitContinuation = cutBy === "limit" ? { tail, start: streamed.length } : undefined;
          joinCutReply = { tail, held: "", requested: cutBy === "limit" };
          agent.followUp({
            role: "user",
            content:
              cutBy === "limit" ? cutReplyAtLimitPrompt(tail) : CUT_REPLY_CONTINUATION_PROMPT,
            timestamp: Date.now(),
          });
        }
      }
    });
  }
  async function finish(
    agent: Agent,
    options: {
      ignoredWrapUp: boolean;
      fallbackState: FallbackStreamState;
      providerFailures: WeakMap<AssistantMessage["content"], boolean>;
      rejectedRequests: RejectedProviderRequest[];
    },
  ) {
    const { fallbackState, providerFailures, rejectedRequests } = options;
    const activeStreamTarget = fallbackState.getActive();
    // Budget abort stops the agent underneath the model, which leaves
    // errorMessage set. Treat that as a soft stop so the turn still ends
    // with a durable assistant message instead of a failed run.
    let budgetExceeded = host.toolCallBudget.exceeded || options.ignoredWrapUp;
    // A saved script can finish before this turn appends any messages.
    const last = agent.state.messages.at(-1);
    const terminalMessage = isHistoryReply(last) ? undefined : last;
    // pi-agent-core records provider failures as an empty assistant message and
    // still resolves the run; state.errorMessage misses length stops and failures
    // that never landed on state.
    const providerFailure =
      !budgetExceeded && terminalMessage ? providerFailureText(terminalMessage) : undefined;
    const error = outputCutFailed
      ? MODEL_OUTPUT_CUT_ERROR
      : agent.state.errorMessage || providerFailure;
    // A turn whose calls past the limit were refused, and which then failed or still ended
    // on tool work, ends with the limit message as it would have without the refusals.
    if (
      !budgetExceeded &&
      (host.toolCallBudget.refused ?? 0) > 0 &&
      !terminatedReply &&
      !host.pausePending &&
      !signal.aborted &&
      (error || toolWorkPendingFinal)
    ) {
      budgetExceeded = true;
    }
    // A turn ended at a terminating tool result leaves the abort's message on the
    // agent; the reply that result carries is the answer, not a failure.
    const endedAtToolResult = Boolean(terminatedReply) && !host.pausePending && !signal.aborted;
    if (error && !budgetExceeded && !endedAtToolResult && (!host.pausePending || signal.aborted)) {
      let message = sanitizeProviderError(activeStreamTarget.model.provider, error);
      const failedAfterAccepting =
        terminalMessage?.role === "assistant" &&
        providerFailures.get(terminalMessage.content) === true;
      if (
        !signal.aborted &&
        terminalMessage?.role === "assistant" &&
        terminalMessage.stopReason !== "aborted" &&
        fallbackState.primaryFailure &&
        fallbackState.backupOutcomes.size > 0 &&
        (request.fallbackModels ?? []).every(
          (choice) =>
            sameModelTarget(choice, request.model) ||
            fallbackState.backupOutcomes.has(modelTargetKey(choice)),
        )
      ) {
        message = modelFallbackFailure(fallbackState.primaryFailure, [
          ...fallbackState.backupOutcomes.values(),
        ]);
      } else if (!failedAfterAccepting) {
        message = await withModelServerCheck(message, activeStreamTarget.config, signal);
      }
      const failure = modelFailure(error, message, {
        provider: activeStreamTarget.config.provider,
        primaryProvider: fallbackState.request.model.provider,
        failedAfterAccepting,
      });
      // Only a rejection nothing explains needs its request's shape to be reproduced.
      throw failure.constructor === Error
        ? attachRejectedRequests(failure, rejectedRequests)
        : failure;
    }
    // Only an assistant message can hold the answer a provider left off the deltas;
    // a trailing tool result is tool output, not the model's reply.
    if (
      !budgetExceeded &&
      terminalMessage?.role === "assistant" &&
      !messageHasToolCall(terminalMessage)
    ) {
      const completedText = assistantText(terminalMessage);
      const terminalText =
        joinDropped && completedText.startsWith(joinDropped)
          ? completedText.slice(joinDropped.length)
          : completedText;
      const sincePendingFinal = streamed.slice(streamedBeforePendingFinal);
      if (terminalText.trim() && !sincePendingFinal.includes(terminalText)) {
        const missing =
          sincePendingFinal && terminalText.startsWith(sincePendingFinal)
            ? terminalText.slice(sincePendingFinal.length)
            : terminalText;
        if (missing) {
          queue.push({ type: "text", text: missing });
          streamed += missing;
          toolWorkPendingFinal = false;
        }
      }
    }
    if (budgetExceeded) {
      const budgetMessage = options.ignoredWrapUp
        ? WRAP_UP_STOPPED_NOTE
        : toolCallBudgetExceededMessage(host.toolCallBudget.limit);
      if (streamed.trim()) {
        const suffix = `\n\n${budgetMessage}`;
        queue.push({ type: "text", text: suffix });
        streamed += suffix;
      } else {
        queue.push({ type: "text", text: budgetMessage });
        streamed = budgetMessage;
      }
    } else if (terminatedReply && !host.pausePending) {
      // The turn ended at a terminating tool result; its reply is the final answer.
      if (streamed.trim()) {
        const suffix = `\n\n${terminatedReply}`;
        queue.push({ type: "text", text: suffix });
        streamed += suffix;
      } else {
        queue.push({ type: "text", text: terminatedReply });
        streamed = terminatedReply;
      }
    } else if (!host.pausePending && toolWorkPendingFinal) {
      if (request.allowSilentEmpty) {
        // Scheduled/FYI runs may finish after tools with no user-visible text.
        streamed = "";
      } else {
        throw new ModelOutputError(MISSING_TOOL_FINAL_RESPONSE_ERROR);
      }
    } else if (!streamed.trim() && !host.pausePending) {
      streamed = "";
      const fallback = terminalMessage?.role === "assistant" ? assistantText(terminalMessage) : "";
      if (fallback.trim()) {
        queue.push({ type: "text", text: fallback });
        streamed = fallback;
      } else if (toolWorkPendingFinal && !request.allowSilentEmpty) {
        throw new ModelOutputError(MISSING_TOOL_FINAL_RESPONSE_ERROR);
      } else if (wouldEndEmpty()) {
        streamed = request.emptyResponseText?.trim() || "No response. Try again.";
        queue.push({ type: "text", text: streamed });
      }
    }

    return { streamed, budgetExceeded, terminalMessage };
  }
  return {
    subscribe,
    finish,
    finishedCalls,
    releaseJoin,
    quotaContinuation: () => (lastAssistantText.trim() ? { text: lastAssistantText } : undefined),
    onRetrying,
    wouldEndEmpty,
    hasNarrated: () => Boolean(streamed.trim()),
    get terminatedReply() {
      return terminatedReply;
    },
    get joiningReply() {
      return Boolean(joinCutReply);
    },
    recordReplayedCall(call: { name: string; arguments: unknown }, result: { isError?: boolean }) {
      toolCalls += 1;
      nudges.completed(call.name, call.arguments, result, result.isError ?? false);
    },
    /** A restored call resolves without a live tool-result turn, so its reminder goes before
     * the continue that lets the model answer. */
    steerResumedSkillNudge(agent: Agent) {
      if (toolWorkRemains()) steerSkillNudge(agent, nudges, skillToolsAvailable);
    },
    endAtToolResult(reply: string | undefined) {
      terminatedReply = reply ?? terminatedReply;
    },
    expectFinalReply() {
      toolWorkPendingFinal = true;
    },
  };
}
export type TurnOutput = ReturnType<typeof createTurnOutput>;
