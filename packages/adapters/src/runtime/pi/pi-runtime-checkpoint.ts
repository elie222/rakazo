import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { Context, Message, ToolCall } from "@earendil-works/pi-ai";
import type { AgentRunModel } from "@rakazo/adapter-kit";
import { uncertainEffectResult } from "../../approvals/approval-effect.js";
import type { ComputerModeCheckpoint, TurnCheckpoint } from "../../runs/turn/turn-checkpoint.js";
import {
  serializeTurnCheckpoint,
  unresolvedTurnCheckpointCalls,
} from "../../runs/turn/turn-checkpoint.js";
import { USE_TOOL } from "../../tools/builtin.tool-definition.js";
import { computerSelection } from "./tools/pi-runtime-computer-mode.js";
import { callTarget, useToolRuns } from "./tools/pi-runtime-use-tool.js";

export const ANSWERED_ON_RESUME = new Set(["ask_user", "request_takeover"]);

export interface TurnStopState {
  pausePending: boolean;
  terminatedReply: string | undefined;
  toolCallBudgetExceeded: boolean;
}

/**
 * Whether a pause, terminating tool reply, or tool-call budget stop already ended this turn,
 * even when Pi 1.6+ also emits synthetic aborted results for trailing calls in the batch.
 */
export function isTurnEndingAfterToolBatch(state: TurnStopState): boolean {
  return state.pausePending || Boolean(state.terminatedReply) || state.toolCallBudgetExceeded;
}

/**
 * Whether a completed tool event represents an executed result to retain for a parallel
 * checkpoint. Pi 1.6+ omits `durationMs` on synthetic "Operation aborted" results for calls
 * that never executed; executed parallel failures still carry `durationMs` and stay kept.
 */
export function shouldRecordFinishedToolCall(
  event: { result: { terminate?: unknown }; isError: boolean; durationMs?: number },
  turnSignal?: AbortSignal,
): boolean {
  return (
    !event.result.terminate &&
    !(event.isError && event.durationMs === undefined && turnSignal?.aborted)
  );
}

export function buildTurnCheckpoint(input: {
  sentContext?: { context: Context; sourceLength: number };
  stateMessages: readonly AgentMessage[];
  restoringCalls: boolean;
  tools: readonly AgentTool[];
  pendingToolCallId: string;
  toolCallCount: number;
  computerMode?: ComputerModeCheckpoint;
  mainModelConfig: AgentRunModel;
  provider: string;
  modelId: string;
  systemPrompt: string;
  representedHistoryIds: ReadonlySet<string>;
  foundConnectorTools?: ReadonlyMap<string, string>;
}): TurnCheckpoint {
  const messages = input.sentContext
    ? [
        ...input.sentContext.context.messages,
        ...input.stateMessages.slice(input.sentContext.sourceLength),
      ]
    : [...input.stateMessages];
  const assistant = messages.findLast((message) => message.role === "assistant");
  const sequential =
    input.restoringCalls ||
    (assistant?.role === "assistant" &&
      assistant.content.some(
        (call) =>
          call.type === "toolCall" &&
          input.tools.find((tool) => tool.name === call.name)?.executionMode === "sequential",
      ));
  // A turn paused on a question or takeover gets its answer on resume without running
  // the call again, so the count it resumes with already includes that call.
  const answeredOnResume =
    assistant?.role === "assistant" &&
    assistant.content.some(
      (call) =>
        call.type === "toolCall" &&
        call.id === input.pendingToolCallId &&
        ANSWERED_ON_RESUME.has(call.name),
    );
  const toolCallCount = input.toolCallCount + (answeredOnResume ? 1 : 0);
  return {
    version: 1 as const,
    ...(input.computerMode
      ? {
          computerMode: {
            ...input.computerMode,
            main: computerSelection(input.mainModelConfig),
          },
        }
      : {}),
    provider: input.provider,
    model: input.modelId,
    systemPrompt: input.systemPrompt,
    pendingToolCallId: input.pendingToolCallId,
    ...(toolCallCount > 0 && { toolCallCount }),
    executionMode: sequential ? ("sequential" as const) : ("parallel" as const),
    messages: messages as Message[],
    historyMessageIds: [...input.representedHistoryIds],
    ...(input.foundConnectorTools?.size
      ? { foundConnectorTools: [...input.foundConnectorTools] }
      : {}),
  };
}

/** The result the replay of a saved turn gives a call that no tool runs again. */
function resultWithoutTool(call: ToolCall, result: { error: string; uncertain?: true }): Message {
  return {
    role: "toolResult",
    toolCallId: call.id,
    toolName: call.name,
    content: [{ type: "text", text: JSON.stringify(result) }],
    isError: true,
    timestamp: Date.now(),
  };
}

/**
 * The result of a later call of a saved parallel batch. Its siblings ran at once, so it may have
 * run when the turn was saved, and its outcome is not known.
 */
export function uncertainCallResult(call: ToolCall): Message {
  return resultWithoutTool(call, uncertainEffectResult(call.name, call.arguments));
}

/**
 * The result of a later call of a saved sequential batch whose tool nothing offers on resume.
 * A sequential tail cannot start after its preceding call pauses, so the call never ran: there is
 * no outcome to verify, and the turn goes on without it.
 */
export function unstartedCallResult(call: ToolCall): Message {
  return resultWithoutTool(call, {
    error: `${callTarget(call)} was not run: it had not started when the turn was saved, and the tool is not available in this run.`,
  });
}

/**
 * The tool that replays a call of a saved turn. A tool kept for the replay (see
 * AgentRunRequest.replayTools) runs the call the saved turn waits on alone. A later call of a
 * sequential batch never started, so it runs only what the model can call now. When the use_tool
 * the model is listed cannot run the tool a call names, the call the turn waits on takes the
 * use_tool kept for the replay, and a later call is answered as not run (see
 * unstartedCallResult), never sent to the run and refused there.
 */
export function replayTool(
  call: ToolCall,
  pending: boolean,
  tools: readonly AgentTool[],
  replayTools: readonly AgentTool[],
): AgentTool | undefined {
  const offered = tools.find((candidate) => candidate.name === call.name);
  if (offered && call.name === USE_TOOL && !useToolRuns(offered, callTarget(call))) {
    if (!pending) return undefined;
    const replay = replayTools.find((candidate) => candidate.name === call.name);
    return replay && useToolRuns(replay, callTarget(call)) ? replay : offered;
  }
  return (
    offered ?? (pending ? replayTools.find((candidate) => candidate.name === call.name) : undefined)
  );
}

export function serializeCapturedTurnCheckpoint(
  checkpoint: TurnCheckpoint,
  pendingToolCallId: string,
  finishedCalls: ReadonlyMap<string, Message>,
): string {
  // Sequential batches publish each prior toolResult into state before the next
  // call starts; any other unresolved call in a sequential batch is an unstarted tail.
  if (checkpoint.executionMode === "sequential") {
    return serializeTurnCheckpoint(checkpoint);
  }
  const unresolved = new Set(unresolvedTurnCheckpointCalls(checkpoint.messages));
  const siblings = checkpoint.messages.flatMap((message) =>
    message.role === "assistant"
      ? message.content.flatMap((call) => {
          if (call.type !== "toolCall" || call.id === pendingToolCallId || !unresolved.has(call))
            return [];
          const result = finishedCalls.get(call.id);
          return result ? [result] : [];
        })
      : [],
  );
  return serializeTurnCheckpoint({
    ...checkpoint,
    messages: [...checkpoint.messages, ...siblings],
  });
}
