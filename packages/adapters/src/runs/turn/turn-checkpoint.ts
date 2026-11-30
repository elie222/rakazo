import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Message, ToolCall } from "@earendil-works/pi-ai";
import type { AgentRunModel } from "@rakazo/adapter-kit";
import { TRANSCRIPT_RESULT_OMITTED } from "../../meetings/meeting-chat.prompt.js";
import { READ_MEETING_TRANSCRIPT } from "../../meetings/meeting-chat.tool-definition.js";
import { withoutThinkingFrom } from "../../runtime/thinking-signatures.js";

export interface ComputerModeSelection {
  provider: string;
  id: string;
  connectionId?: string;
  auth: "oauth" | "api-key";
  thinkingLevel?: AgentRunModel["thinkingLevel"];
}

export interface ComputerModeCheckpoint {
  version: 1;
  mode: "main" | "computer";
  main: ComputerModeSelection;
  computer: ComputerModeSelection;
}

/** Internal, versioned transcript; never a client event payload. */
export interface TurnCheckpoint {
  version: 1;
  /** Credential-free role state; absent on legacy checkpoints. */
  computerMode?: ComputerModeCheckpoint;
  provider: string;
  model: string;
  systemPrompt: string;
  pendingToolCallId: string;
  messages: Message[];
  historyMessageIds?: string[];
  /** Connector tool IDs shown by find_tool and the connector that owns each one. */
  foundConnectorTools?: [id: string, connectorId: string][];
  /** The instructions the saved system prompt was built from; own writes resume guarding on it. */
  ownInstructionsBaseline?: string;
  /**
   * Saved by a routine run its owner let use their computer, for a turn known to have read only
   * what that run was offered. The resumed run keeps that mode, and a turn saved without it never
   * resumes with that computer (see loadRunRecords).
   */
  ownerComputerRoutine?: boolean;
  /** Executor-assigned occurrences include canonical arguments and the paused call. */
  effectOccurrences?: Array<{ executionId: string; fingerprint: string; occurrence: number }>;
  /** Tool calls the turn made before it was saved; the resumed turn counts on from here. */
  toolCallCount?: number;
  /** The reply so far, saved only when the turn was handed back between steps. */
  reply?: unknown;
  /** Only explicit sequential checkpoints guarantee an unstarted tail. */
  executionMode?: "parallel" | "sequential";
}

export function serializeTurnCheckpoint(checkpoint: TurnCheckpoint): string {
  return JSON.stringify({
    ...checkpoint,
    messages: checkpoint.messages.map(withoutSavedMeetingResult),
  });
}

/** Keep the wire result paired with its call while leaving the transcript in its authorized store. */
export function withoutSavedMeetingResult<T extends AgentMessage>(message: T): T {
  if (message.role !== "toolResult" || message.toolName !== READ_MEETING_TRANSCRIPT) return message;
  return {
    ...message,
    content: [{ type: "text", text: TRANSCRIPT_RESULT_OMITTED }],
    details: undefined,
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether `value` is a list of objects, each one that `accepts` allows. */
function listOf(value: unknown, accepts: (entry: Record<string, unknown>) => boolean): boolean {
  return Array.isArray(value) && value.every((entry) => isRecord(entry) && accepts(entry));
}

/** A call a resumed turn can look up by its name and run with its arguments. */
const readableCall = (part: Record<string, unknown>) =>
  typeof part.id === "string" && typeof part.name === "string" && isRecord(part.arguments);

/** An occurrence the executor saved with a turn: the effect's id, its fingerprint and its number. */
const readableOccurrence = (entry: Record<string, unknown>) =>
  typeof entry.executionId === "string" &&
  typeof entry.fingerprint === "string" &&
  typeof entry.occurrence === "number";

/**
 * Whether a saved transcript is one a resumed turn can replay. Every reader of a saved turn walks
 * it the same way: a call is looked up by its name and run with its arguments, and a result is
 * paired with its call by id. A transcript without that shape is refused here, so the decision
 * made on a saved turn before the run is assembled (see loadRunRecords) and the restore of that
 * turn agree on whether it can be read.
 */
function readableTranscript(messages: readonly unknown[]): boolean {
  return messages.every((message: unknown) => {
    if (!isRecord(message)) return false;
    switch (message.role) {
      case "assistant":
        return listOf(message.content, (part) =>
          part.type === "toolCall" ? readableCall(part) : typeof part.type === "string",
        );
      case "toolResult":
        return (
          typeof message.toolCallId === "string" &&
          typeof message.toolName === "string" &&
          listOf(message.content, isRecord)
        );
      case "system":
      case "user":
        return typeof message.content === "string" || listOf(message.content, isRecord);
      default:
        return false;
    }
  });
}

export class UnsupportedTurnCheckpointError extends Error {
  constructor() {
    super("Unsupported turn checkpoint");
    this.name = "UnsupportedTurnCheckpointError";
  }
}

export function restoreTurnCheckpoint(
  blob: string,
  model: Pick<AgentRunModel, "provider" | "id">,
): TurnCheckpoint {
  const checkpoint = JSON.parse(blob) as TurnCheckpoint | null;
  if (
    !checkpoint ||
    typeof checkpoint !== "object" ||
    checkpoint.version !== 1 ||
    typeof checkpoint.systemPrompt !== "string" ||
    typeof checkpoint.provider !== "string" ||
    typeof checkpoint.model !== "string" ||
    typeof checkpoint.pendingToolCallId !== "string" ||
    !Array.isArray(checkpoint.messages) ||
    !readableTranscript(checkpoint.messages) ||
    (checkpoint.effectOccurrences !== undefined &&
      !listOf(checkpoint.effectOccurrences, readableOccurrence)) ||
    (checkpoint.foundConnectorTools !== undefined &&
      (!Array.isArray(checkpoint.foundConnectorTools) ||
        !checkpoint.foundConnectorTools.every(
          (entry) =>
            Array.isArray(entry) &&
            entry.length === 2 &&
            typeof entry[0] === "string" &&
            typeof entry[1] === "string",
        )))
  ) {
    throw new UnsupportedTurnCheckpointError();
  }
  const messages = checkpoint.messages.map(withoutSavedMeetingResult);
  while (messages.at(-1)?.role === "assistant") {
    const tail = messages.at(-1)!;
    if (tail.role !== "assistant" || (tail.stopReason !== "aborted" && tail.stopReason !== "error"))
      break;
    messages.pop();
  }
  return {
    ...checkpoint,
    messages:
      checkpoint.provider === model.provider && checkpoint.model === model.id
        ? messages
        : withoutThinkingFrom(messages, 0),
  };
}

/** The calls a saved turn runs when it resumes: the pending one, or every unresolved one in turn. */
export function resumingTurnCheckpointCalls(checkpoint: TurnCheckpoint): ToolCall[] {
  const unresolved = unresolvedTurnCheckpointCalls(checkpoint.messages);
  return checkpoint.executionMode === "sequential"
    ? unresolved
    : unresolved.filter((call) => call.id === checkpoint.pendingToolCallId);
}

/** Match results in transcript order: wire IDs may repeat in later responses. */
export function unresolvedTurnCheckpointCalls(messages: Message[]): ToolCall[] {
  const pending = new Map<string, ToolCall>();
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const call of message.content) if (call.type === "toolCall") pending.set(call.id, call);
    } else if (message.role === "toolResult") {
      pending.delete(message.toolCallId);
    }
  }
  return [...pending.values()];
}
