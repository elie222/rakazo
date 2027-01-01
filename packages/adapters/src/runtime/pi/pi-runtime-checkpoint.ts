import { createHash } from "node:crypto";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { Context, JsonValue, Message, ToolCall } from "@earendil-works/pi-ai";
import type { AgentRunModel } from "@rakazo/adapter-kit";
import { CUT_REPLY_CONTINUATION_PROMPT } from "../../runs/assembly/continuation.prompt.js";
import { isAnsweredOnResumeCall } from "../../runs/turn/answered-on-resume.js";
import { runToolCallIds } from "../../runs/turn/tool-call-ids.js";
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

export interface ScriptExecution {
  toolStage?: "unavailable" | "arguments" | "execute";
  id: string;
  /** A saved script supplies its own opening. A live script is already in agent state. */
  start?: Message[];
  completed: { name: string; failed: boolean }[];
  pending?: { name: string; arguments: Record<string, JsonValue> };
}

// Pi leaves IDs in the model's own messages untouched. Nine alphanumeric
// characters also work with Mistral. The full execution key stays on the call.
function scriptChildId(messages: Message[], executionKey: string) {
  const { used } = runToolCallIds(messages);
  for (let attempt = 0; ; attempt++) {
    const id = createHash("sha256").update(`${executionKey}:${attempt}`).digest("hex").slice(0, 9);
    if (!used.has(id)) return id;
  }
}

// Keep the provider's original batch intact, including any signed reasoning
// before later calls. Resume the pending child immediately after its script.
function insertScriptChild(messages: AgentMessage[], id: string, child: ToolCall) {
  const index = messages.findLastIndex((message) => message.role === "assistant");
  const parent = messages[index];
  if (parent?.role !== "assistant") throw new Error("Missing script response");
  const at = parent.content.findIndex((part) => part.type === "toolCall" && part.id === id);
  if (at < 0) throw new Error("Missing script call");
  messages[index] = { ...parent, content: parent.content.toSpliced(at + 1, 0, child) };
}

export function buildTurnCheckpoint(input: {
  sentContext?: { context: Context; sourceLength: number };
  stateMessages: readonly AgentMessage[];
  scriptExecution?: ScriptExecution;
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
  turnMessageIds?: ReadonlySet<string>;
  foundConnectorTools?: ReadonlyMap<string, string>;
}): TurnCheckpoint {
  const messages = input.sentContext
    ? [
        ...input.sentContext.context.messages,
        ...input.stateMessages.slice(input.sentContext.sourceLength),
      ]
    : [...input.stateMessages];
  const script = input.scriptExecution;
  let pendingToolCallId = input.pendingToolCallId;
  if (script?.pending) {
    // The VM cannot resume. Close the script and leave only its child unresolved,
    // with the same execution identity that owns the approval.
    const call = script.pending;
    const direct = input.tools.some((tool) => tool.name === call.name);
    if (!script.start) pendingToolCallId = scriptChildId(messages, input.pendingToolCallId);
    if (script.start) messages.push(...script.start);
    insertScriptChild(messages, script.id, {
      type: "toolCall",
      id: pendingToolCallId,
      ...(!script.start && { providerCallId: input.pendingToolCallId }),
      name: direct ? call.name : USE_TOOL,
      arguments: direct ? call.arguments : call,
    });
    messages.push({
      role: "toolResult",
      toolCallId: script.id,
      toolName: "code_mode",
      isError: true,
      timestamp: Date.now(),
      content: [
        { type: "text", text: `${interruptedScript}\n${JSON.stringify(script.completed)}` },
      ],
    });
  }
  const assistant = messages.findLast((message) => message.role === "assistant");
  const sequential =
    Boolean(script?.pending) ||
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
        call.type === "toolCall" && call.id === pendingToolCallId && isAnsweredOnResumeCall(call),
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
    pendingToolCallId,
    ...(toolCallCount > 0 && { toolCallCount }),
    executionMode: sequential ? ("sequential" as const) : ("parallel" as const),
    messages: messages as Message[],
    historyMessageIds: [...input.representedHistoryIds],
    ...(input.turnMessageIds && { turnMessageIds: [...input.turnMessageIds] }),
    ...(input.foundConnectorTools?.size
      ? { foundConnectorTools: [...input.foundConnectorTools] }
      : {}),
  };
}

export function serializeCapturedTurnCheckpoint(
  checkpoint: TurnCheckpoint,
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
          if (
            call.type !== "toolCall" ||
            call.id === checkpoint.pendingToolCallId ||
            !unresolved.has(call)
          )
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

/** Shapes a checkpoint for a 429 quota-wait continuation without replaying the failed assistant turn. */
export function applyQuotaContinuationCheckpoint(
  checkpoint: TurnCheckpoint,
  last: Extract<AgentMessage, { role: "assistant" }>,
  partial: TurnCheckpoint["quotaContinuation"] | undefined,
  previousPartial: TurnCheckpoint["quotaContinuation"] | undefined,
  deliverShells: (
    push: (content: Extract<Message, { role: "user" }>["content"]) => void,
  ) => Promise<void>,
): Promise<void> {
  // Resolve the current bot selection on resume, even after a backup failed.
  delete checkpoint.backupModel;
  delete checkpoint.computerMode;
  // Never replay incomplete tool calls from the failed response.
  checkpoint.messages.pop();
  // Replace the previous join only when the same reply was interrupted again.
  const note = checkpoint.messages.at(-1);
  if (
    partial &&
    previousPartial &&
    note?.role === "user" &&
    note.content === CUT_REPLY_CONTINUATION_PROMPT &&
    checkpoint.messages.at(-2)?.role === "assistant" &&
    partial.text.startsWith(previousPartial.text)
  ) {
    checkpoint.messages.splice(-2);
  }
  return deliverShells((content) => {
    checkpoint.messages.push({ role: "user", content, timestamp: Date.now() });
  }).then(() => {
    if (!partial) return;
    checkpoint.quotaContinuation = partial;
    checkpoint.messages.push(
      {
        ...last,
        stopReason: "stop",
        errorMessage: undefined,
        content: [{ type: "text", text: partial.text }],
      },
      { role: "user", content: CUT_REPLY_CONTINUATION_PROMPT, timestamp: Date.now() },
    );
  });
}
