import { USE_TOOL } from "../../tools/builtin.tool-definition.js";

const ANSWERED_ON_RESUME = new Set(["ask_user", "request_takeover"]);

type ResumeCall = { name: string; arguments?: unknown };

/**
 * A question or takeover is already answered when its run resumes. A direct call is named
 * that tool. A use_tool call is one only when it names that tool; its arguments may be the
 * object the model sent or the same object as a JSON string, and the inner arguments may
 * themselves be an object or a JSON string. Any other wrapped tool still runs again.
 */
export function isAnsweredOnResumeCall(call: ResumeCall): boolean {
  return ANSWERED_ON_RESUME.has(toolTargetName(call));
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

export function toolTargetName(call: ResumeCall): string {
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
