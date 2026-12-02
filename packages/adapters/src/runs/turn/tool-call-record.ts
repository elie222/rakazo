import type { AgentToolCompletion } from "@rakazo/adapter-kit";
import type { ToolCallOutcome, ToolCallRecord } from "@rakazo/contracts";
import {
  TOOL_CALL_ARGUMENTS_MAX_CHARS,
  TOOL_CALL_ERROR_MAX_CHARS,
  TOOL_CALL_HISTORY_TEXT_MAX_CHARS,
  TOOL_CALL_RESULT_HEAD_MAX_CHARS,
} from "@rakazo/contracts";
import { redactSecrets } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { createToolCallRecord } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { sanitizeConnectorError } from "../../integrations/connector-safety.js";
import { toolCompletionOutcome } from "./tool-completion-audit.js";
import { toolResultError } from "./tool-result-error.js";
import {
  bounded,
  IMAGE_NOT_KEPT,
  keptToolArguments,
  secretCarryingTool,
} from "./tool-step-calls.js";

/** What one call's trace holds, already redacted with the run's secrets and capped. */
export type ToolCallTrace = {
  executionId: string;
  tool: string;
  durationMs: number;
  outcome: ToolCallOutcome;
  arguments?: string;
  error?: string;
  resultBytes?: number;
  resultShortened?: boolean;
  resultHead?: string;
};

/** The text a call returned, joined as the model read it; images stand in for themselves. */
function resultText(completion: AgentToolCompletion): string | undefined {
  const content = (completion.result as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return undefined;
  const text = content
    .map((part: { type?: unknown; text?: unknown }) =>
      part?.type === "text" && typeof part.text === "string"
        ? part.text
        : part?.type === "image"
          ? IMAGE_NOT_KEPT
          : "",
    )
    .filter(Boolean)
    .join("\n")
    .trim();
  return text || undefined;
}

/**
 * One call's trace, built before anything is stored: the arguments and any error or result head are
 * redacted with the run's secrets and capped, so nothing else ever holds the raw values.
 */
export function toolCallTrace(completion: AgentToolCompletion, secrets: string[]): ToolCallTrace {
  const outcome: ToolCallOutcome = completion.paused
    ? "paused"
    : toolCompletionOutcome(completion) === "failed"
      ? "failed"
      : "succeeded";
  const failure =
    completion.error === undefined ? toolResultError(completion.result) : completion.error;
  // A secret-carrying call keeps neither its error nor its result head, as its kept step does not:
  // both can name or hold secret values. How much came back is never itself a secret.
  const secretCarrying = secretCarryingTool(completion.name);
  const error =
    failure === undefined || secretCarrying ? undefined : sanitizeConnectorError(failure, secrets);
  // Only a failure's head is ever shown.
  const keepsHead = outcome === "failed" && !secretCarrying;
  const text = resultText(completion);
  // A shortened result says how large it was before the cut; `result` holds only what was kept.
  const bytes =
    completion.resultBytes ?? (text === undefined ? undefined : Buffer.byteLength(text, "utf8"));
  const head =
    text === undefined || !keepsHead
      ? undefined
      : bounded(text, TOOL_CALL_RESULT_HEAD_MAX_CHARS, secrets);
  return {
    // Named and redacted as the completion audit names them: a model-chosen name can carry a secret.
    executionId: redactSecrets(completion.executionId, secrets),
    tool: redactSecrets(completion.name, secrets),
    durationMs: completion.durationMs,
    outcome,
    arguments: bounded(
      keptToolArguments(completion.arguments, secrets) ?? "{}",
      TOOL_CALL_ARGUMENTS_MAX_CHARS,
      secrets,
    ),
    ...(error === undefined ? {} : { error: bounded(error, TOOL_CALL_ERROR_MAX_CHARS, secrets) }),
    ...(bytes === undefined ? {} : { resultBytes: bytes }),
    ...(completion.resultShortened ? { resultShortened: true } : {}),
    ...(head === undefined ? {} : { resultHead: head }),
  };
}

/** Where a call's trace belongs: the run that made it, and the Space that may keep it. */
export type ToolCallTraceTarget = {
  spaceId: string;
  threadId: string;
  botId: string;
  runId: string;
};

/**
 * Keeps the trace of a finished call when the Space still keeps them. Never throws: a run's own work
 * must not fail because its explanation could not be stored, so a refused or broken write is logged.
 */
export async function recordToolCall(
  prisma: Pick<PrismaClient, "$transaction">,
  keepsRecords: boolean,
  target: ToolCallTraceTarget,
  completion: AgentToolCompletion,
  secrets: string[],
): Promise<void> {
  if (!keepsRecords) return;
  // Building the trace is inside the attempt too: a throw there must not replace the call's own error.
  await bestEffort(
    `keep the tool call record for ${target.runId}`,
    (async () => {
      await createToolCallRecord(prisma, { ...target, ...toolCallTrace(completion, secrets) });
    })(),
  );
}

/**
 * A run's kept calls as a bot reads them in history: redacted again with the run's secrets and
 * bounded tighter, so a page of conversation and its calls stays inside one response. A call that
 * succeeded keeps no result head; a failed one keeps the little that says what it returned.
 */
export function historyToolCalls(
  calls: readonly ToolCallRecord[],
  secrets: string[],
): Array<Record<string, unknown>> {
  return calls.map((call) => {
    const failed = call.outcome === "failed";
    return {
      tool: redactSecrets(call.tool, secrets),
      outcome: call.outcome,
      durationMs: call.durationMs,
      ...(call.arguments === undefined
        ? {}
        : { arguments: bounded(call.arguments, TOOL_CALL_HISTORY_TEXT_MAX_CHARS, secrets) }),
      ...(call.error === undefined
        ? {}
        : { error: bounded(call.error, TOOL_CALL_HISTORY_TEXT_MAX_CHARS, secrets) }),
      ...(call.resultBytes === undefined ? {} : { resultBytes: call.resultBytes }),
      ...(call.resultShortened ? { resultShortened: true } : {}),
      ...(failed && call.resultHead !== undefined
        ? { resultHead: bounded(call.resultHead, TOOL_CALL_HISTORY_TEXT_MAX_CHARS, secrets) }
        : {}),
    };
  });
}
