import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { Context, JsonValue, Message } from "@earendil-works/pi-ai";
import type { AgentRunModel } from "@rakazo/adapter-kit";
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

const ANSWERED_ON_RESUME = new Set(["ask_user", "request_takeover"]);

type ResumeCall = { name: string; arguments?: unknown };

/**
 * A question or takeover is already answered when its run resumes. A direct call is named
 * that tool. A use_tool call is one only when it names that tool; its arguments may be the
 * object the model sent or the same object as a JSON string, and the inner arguments may
 * themselves be an object or a JSON string. Any other wrapped tool still runs again.
 */
export function isAnsweredOnResumeCall(call: ResumeCall): boolean {
  return ANSWERED_ON_RESUME.has(interactionName(call));
}

/** Whether this tool result is the answer already given for a question or takeover. */
export function isAnsweredOnResumeResult(
  result: { role?: string; toolName?: string; toolCallId?: string } | undefined,
  messages: readonly { role: string; content?: unknown }[],
): boolean {
  if (result?.role !== "toolResult" || typeof result.toolName !== "string") return false;
  if (ANSWERED_ON_RESUME.has(result.toolName)) return true;
  if (result.toolName !== USE_TOOL || typeof result.toolCallId !== "string") return false;
  const call = toolCallById(messages, result.toolCallId);
  return call ? isAnsweredOnResumeCall(call) : false;
}

function interactionName(call: ResumeCall): string {
  if (call.name !== USE_TOOL) return call.name;
  return useToolTargetName(call.arguments) ?? call.name;
}

/** The tool use_tool names, from object arguments or from one or two layers of JSON text. */
function useToolTargetName(value: unknown): string | undefined {
  const args = argumentsRecord(value);
  if (!args || !Object.hasOwn(args, "name")) return undefined;
  const name = args.name;
  return typeof name === "string" && name.length > 0 ? name : undefined;
}

function argumentsRecord(value: unknown, depth = 0): Record<string, unknown> | undefined {
  if (typeof value === "string") {
    if (depth >= 2) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      return undefined;
    }
    return argumentsRecord(parsed, depth + 1);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function toolCallById(
  messages: readonly { role: string; content?: unknown }[],
  toolCallId: string,
): ResumeCall | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (let part = message.content.length - 1; part >= 0; part -= 1) {
      const call = message.content[part];
      if (!isToolCallPart(call) || call.id !== toolCallId) continue;
      return call;
    }
  }
  return undefined;
}

function isToolCallPart(
  part: unknown,
): part is { type: "toolCall"; id: string; name: string; arguments?: unknown } {
  if (!part || typeof part !== "object") return false;
  const call = part as { type?: unknown; id?: unknown; name?: unknown };
  return call.type === "toolCall" && typeof call.id === "string" && typeof call.name === "string";
}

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
