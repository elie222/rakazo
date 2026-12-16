import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { Context, JsonValue, Message } from "@earendil-works/pi-ai";
import type { AgentRunModel } from "@rakazo/adapter-kit";
import { isAnsweredOnResumeCall } from "../../runs/turn/answered-on-resume.js";
import type {
  ComputerModeCheckpoint,
  TurnCheckpoint,
  TurnModelSelection,
} from "../../runs/turn/turn-checkpoint.js";
import {
  serializeTurnCheckpoint,
  unresolvedTurnCheckpointCalls,
} from "../../runs/turn/turn-checkpoint.js";
import { USE_TOOL } from "../../tools/builtin.tool-definition.js";
import { HISTORY_ASSISTANT, NO_USAGE } from "./pi-runtime-history.js";
import { interruptedScript } from "./tools/code-mode/code-mode.tool-definition.js";
import { turnModelSelection } from "./tools/pi-runtime-computer-mode.js";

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

export interface RoutineReplay {
  id: string;
  start: Message[];
  offered: ReadonlySet<string>;
  completed: { name: string; failed: boolean }[];
  pending?: { name: string; arguments: Record<string, JsonValue> };
}

export function buildTurnCheckpoint(input: {
  sentContext?: { context: Context; sourceLength: number };
  stateMessages: readonly AgentMessage[];
  routineReplay?: RoutineReplay;
  restoringCalls: boolean;
  tools: readonly AgentTool[];
  pendingToolCallId: string;
  toolCallCount: number;
  computerMode?: ComputerModeCheckpoint;
  backupModel?: TurnModelSelection;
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
  const replay = input.routineReplay;
  if (replay?.pending) {
    // The VM cannot resume. Close the script and leave only its child unresolved,
    // with the same execution identity that owns the approval.
    const call = replay.pending;
    const direct = replay.offered.has(call.name);
    const timestamp = Date.now();
    messages.push(
      ...replay.start,
      {
        role: "toolResult",
        toolCallId: replay.id,
        toolName: "code_mode",
        isError: true,
        timestamp,
        content: [
          { type: "text", text: `${interruptedScript}\n${JSON.stringify(replay.completed)}` },
        ],
      },
      {
        role: "assistant",
        ...HISTORY_ASSISTANT,
        usage: NO_USAGE,
        stopReason: "toolUse",
        timestamp,
        content: [
          {
            type: "toolCall",
            id: input.pendingToolCallId,
            name: direct ? call.name : USE_TOOL,
            arguments: direct ? call.arguments : call,
          },
        ],
      },
    );
  }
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
        isAnsweredOnResumeCall(call),
    );
  const toolCallCount = input.toolCallCount + (answeredOnResume ? 1 : 0);
  return {
    version: 1 as const,
    ...(input.computerMode
      ? {
          computerMode: {
            ...input.computerMode,
            main: turnModelSelection(input.mainModelConfig),
          },
        }
      : {}),
    ...(input.backupModel && { backupModel: input.backupModel }),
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
