import { ToolImageRecovery, type RecoveryImageSnapshot } from "../../runtime/context/tool-result-recovery.js";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Message, ToolCall } from "@earendil-works/pi-ai";
import type { AgentRunModel } from "@rakazo/adapter-kit";
import { containsSecret, redactSecrets } from "@rakazo/core";
import { redactConnectorPayload } from "../../integrations/connector-safety.js";
import { TRANSCRIPT_RESULT_OMITTED } from "../../meetings/meeting-chat.prompt.js";
import { READ_MEETING_TRANSCRIPT } from "../../meetings/meeting-chat.tool-definition.js";
import {
  expireToolResultNotice,
  toolResultRecoveryId,
  TOOL_RESULT_UNAVAILABLE,
} from "../../runtime/context/tool-result-recovery.prompt.js";
import { ToolResultRecovery, type ToolResultRecoverySnapshot } from "../../runtime/context/tool-result-recovery.js";
import { READ_TOOL_RESULT } from "../../runtime/context/tool-result-recovery.tool-definition.js";
import { withoutThinkingFrom } from "../../runtime/thinking-signatures.js";
import {
  QUOTA_REPLY_CONTINUATION_PROMPT,
  quotaShellOutputPrompt,
} from "../assembly/continuation.prompt.js";
import { isAnsweredOnResumeCall } from "./answered-on-resume.js";

export interface TurnModelSelection {
  provider: string;
  id: string;
  connectionId?: string;
  fixedPersonalConnection?: true;
  auth: "oauth" | "api-key";
  thinkingLevel?: AgentRunModel["thinkingLevel"];
}

export interface ComputerModeCheckpoint {
  version: 1;
  mode: "main" | "computer";
  main: TurnModelSelection;
  computer: TurnModelSelection;
}

const replyMetadata = new Set([
  "version",
  "keptResultChars",
  "progressBudgetStart",
  "steeringResets",
  "lastSteeringResetAt",
  "turnStartedAtMs",
  "count",
  "durationMs",
  "succeeded",
  "failed",
  "stopped",
]);

/** Internal, versioned transcript; never a client event payload. */
export interface TurnCheckpoint {
  version: 1;
  /** Credential-free role state; absent on legacy checkpoints. */
  computerMode?: ComputerModeCheckpoint;
  /** Active backup account for a turn saved outside computer mode. */
  backupModel?: TurnModelSelection;
  /** The active model was suspended until its provider quota replenishes. */
  quotaWait?: true;
  /** Bounded text evidence retained across quota suspensions. */
  toolResultRecovery?: ToolResultRecoverySnapshot;
  toolImageRecovery?: RecoveryImageSnapshot;
  /** Deadline and start of the current quota suspension, independent of scheduler wakeups. */
  quotaSchedule?: { retryAt: number; startedAt: number };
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
  /** Executor-assigned occurrences include canonical arguments and the paused call. */
  effectOccurrences?: Array<{ executionId: string; fingerprint: string; occurrence: number }>;
  /** Tool calls the turn made before it was saved; the resumed turn counts on from here. */
  toolCallCount?: number;
  /** The reply so far, saved only when the turn was handed back between steps. */
  reply?: unknown;
  /** Visible assistant text interrupted by a replenishable provider quota. */
  quotaContinuation?: { tail: string };
  /** Completed background shells collected before a quota suspension. */
  quotaShellOutput?: { content: string };
  routineItemsEnabled?: true;
  routineItemNotes?: unknown;
  /** Only explicit sequential checkpoints guarantee an unstarted tail. */
  executionMode?: "parallel" | "sequential";
}

function checkpointRecovery(
  checkpoint: TurnCheckpoint,
  secrets: readonly string[] = [],
): ToolResultRecoverySnapshot | undefined {
  if (!checkpoint.quotaWait || !checkpoint.toolResultRecovery) return undefined;
  const referenced = new Set<string>();
  for (const message of checkpoint.messages) {
    if (
      message.role !== "toolResult" ||
      message.toolName === READ_MEETING_TRANSCRIPT ||
      message.toolName === READ_TOOL_RESULT ||
      message.toolName === "get_current_location"
    ) continue;
    for (const part of message.content) {
      if (part.type !== "text") continue;
      const id = toolResultRecoveryId(part.text);
      if (id) referenced.add(id);
    }
  }
  const entries = new ToolResultRecovery(secrets, checkpoint.toolResultRecovery)
    .snapshot()
    .entries.filter((entry) => referenced.has(entry.id));
  return entries.length ? { version: 1, entries } : undefined;
}

export function serializeTurnCheckpoint(
  checkpoint: TurnCheckpoint,
  coordinates?: string[],
): string {
  checkpoint = {
    ...checkpoint,
    toolResultRecovery: checkpointRecovery(checkpoint, coordinates),
    toolImageRecovery:
      checkpoint.quotaWait && checkpoint.toolImageRecovery && !coordinates?.length
        ? new ToolImageRecovery(checkpoint.toolImageRecovery).snapshot()
        : undefined,
  };
  const retainedIds = new Set(
    checkpoint.toolResultRecovery?.entries.map((entry) => entry.id),
  );
  const sanitized = checkpoint.messages.map((message) =>
    sanitizeSavedToolEvidence(message, retainedIds),
  );
  if (!coordinates?.length) return JSON.stringify({ ...checkpoint, messages: sanitized });

  // Redaction can change both a signed block and the conversation prefix it authenticates.
  const messages = withoutThinkingFrom(sanitized, 0);

  // Keep interrupted quota responses outside unresolved-call recovery.
  // Restoration must see them at the tail and discard their incomplete calls.
  const interrupted: Message[] = [];
  if (checkpoint.quotaWait) {
    while (true) {
      const tail = messages.at(-1);
      if (
        tail?.role !== "assistant" ||
        (tail.stopReason !== "error" && tail.stopReason !== "aborted")
      ) {
        break;
      }
      interrupted.unshift(tail);
      messages.pop();
    }
  }

  // A redacted argument is evidence of a past call, never input to execute on resume.
  for (const call of unresolvedTurnCheckpointCalls(messages)) {
    if (call.id === checkpoint.pendingToolCallId && isAnsweredOnResumeCall(call)) continue;
    if (!containsSecret(call.arguments, coordinates)) continue;
    messages.push({
      role: "toolResult",
      toolCallId: call.id,
      toolName: call.name,
      content: [{ type: "text", text: TOOL_RESULT_UNAVAILABLE }],
      isError: true,
      timestamp: Date.now(),
    });
  }
  messages.push(...interrupted);

  // Preserve the original instruction baseline, identifiers and counters for exact replay.
  return JSON.stringify({ ...checkpoint, messages }, (key, value) => {
    if (key === "quotaContinuation" && value === checkpoint.quotaContinuation && value) {
      return { tail: redactSecrets(value.tail, coordinates) };
    }
    if (key === "reply" && value === checkpoint.reply && value && typeof value === "object") {
      // Step counts and timing are trusted replay metadata even when they equal a coordinate.
      return JSON.parse(
        JSON.stringify(value, (field, item) => {
          if (typeof item === "string") return redactSecrets(item, coordinates);
          if (typeof item === "number" && !replyMetadata.has(field))
            return redactConnectorPayload(item, coordinates);
          return item;
        }),
      );
    }
    if (key === "arguments" || key === "details" || key === "reply" || key === "routineItemNotes")
      return value === undefined ? value : redactConnectorPayload(value, coordinates);
    if (typeof value === "string" && (key === "text" || key === "thinking" || key === "content"))
      return redactSecrets(value, coordinates);
    return value;
  });
}

/** Keep the wire result paired with its call without saving the evidence the tool read. */
export function withoutSavedToolEvidence<T extends AgentMessage>(message: T): T {
  return sanitizeSavedToolEvidence(message);
}

export function sanitizeSavedToolEvidence<T extends AgentMessage>(
  message: T,
  retainedIds?: ReadonlySet<string>,
): T {
  if (message.role !== "toolResult") return message;
  const note =
    message.toolName === READ_MEETING_TRANSCRIPT
      ? TRANSCRIPT_RESULT_OMITTED
      : message.toolName === READ_TOOL_RESULT || message.toolName === "get_current_location"
        ? TOOL_RESULT_UNAVAILABLE
        : undefined;
  if (!note) {
    const content = message.content.map((part) => {
      if (part.type !== "text") return part;
      const id = toolResultRecoveryId(part.text);
      if (id && retainedIds?.has(id)) return part;
      const text = expireToolResultNotice(part.text);
      return text === part.text ? part : { ...part, text };
    });
    return content.some((part, index) => part !== message.content[index])
      ? { ...message, content }
      : message;
  }
  return {
    ...message,
    content: [{ type: "text", text: note }],
    details: undefined,
  };
}

export function restoreTurnCheckpoint(
  blob: string,
  model: Pick<AgentRunModel, "provider" | "id">,
): TurnCheckpoint {
  const checkpoint = JSON.parse(blob) as TurnCheckpoint;
  if (
    checkpoint.version !== 1 ||
    typeof checkpoint.systemPrompt !== "string" ||
    typeof checkpoint.provider !== "string" ||
    typeof checkpoint.model !== "string" ||
    typeof checkpoint.pendingToolCallId !== "string" ||
    !Array.isArray(checkpoint.messages) ||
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
    throw new Error("Unsupported turn checkpoint");
  }
  checkpoint.toolResultRecovery = checkpointRecovery(checkpoint);
  checkpoint.toolImageRecovery =
    checkpoint.quotaWait && checkpoint.toolImageRecovery
      ? new ToolImageRecovery(checkpoint.toolImageRecovery).snapshot()
      : undefined;
  const retainedIds = new Set(
    checkpoint.toolResultRecovery?.entries.map((entry) => entry.id),
  );
  const messages = checkpoint.messages.map((message) =>
    sanitizeSavedToolEvidence(message, retainedIds),
  );
  const interrupted = messages.at(-1);
  while (messages.at(-1)?.role === "assistant") {
    const tail = messages.at(-1)!;
    if (tail.role !== "assistant" || (tail.stopReason !== "aborted" && tail.stopReason !== "error"))
      break;
    messages.pop();
  }
  if (
    checkpoint.quotaContinuation?.tail &&
    interrupted?.role === "assistant" &&
    (interrupted.stopReason === "error" || interrupted.stopReason === "aborted")
  ) {
    // Consecutive quota suspensions carry the accumulated visible reply.
    // Replace the previous synthetic continuation instead of repeating it.
    // Never cross intervening user messages or completed tool results.
    const previousNote = messages.at(-1);
    const previousReply = messages.at(-2);
    if (
      previousNote?.role === "user" &&
      previousNote.content === QUOTA_REPLY_CONTINUATION_PROMPT &&
      previousReply?.role === "assistant" &&
      previousReply.content.length === 1 &&
      previousReply.content[0]?.type === "text" &&
      checkpoint.quotaContinuation.tail.startsWith(previousReply.content[0].text)
    ) {
      messages.splice(-2, 2);
    }
    messages.push(
      {
        ...interrupted,
        stopReason: "stop",
        errorMessage: undefined,
        content: [{ type: "text", text: checkpoint.quotaContinuation.tail }],
      },
      {
        role: "user",
        content: QUOTA_REPLY_CONTINUATION_PROMPT,
        timestamp: interrupted.timestamp + 1,
      },
    );
  }
  // Keep the reconstructed reply and its continuation instruction adjacent.
  // Otherwise a later quota interruption cannot deduplicate that continuation.
  if (checkpoint.quotaShellOutput?.content) {
    const shellMessage = {
      role: "user" as const,
      content: quotaShellOutputPrompt(checkpoint.quotaShellOutput.content),
      timestamp: Date.now(),
    };
    const last = messages.at(-1);
    const previous = messages.at(-2);
    if (
      last?.role === "user" &&
      last.content === QUOTA_REPLY_CONTINUATION_PROMPT &&
      previous?.role === "assistant"
    ) {
      messages.splice(messages.length - 2, 0, shellMessage);
    } else {
      messages.push(shellMessage);
    }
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
