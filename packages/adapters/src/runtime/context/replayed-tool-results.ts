import { createHash } from "node:crypto";
import type { Context, Message } from "@earendil-works/pi-ai";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { isVerbatimToolResult, toolCallIdentity } from "../../mcp/verbatim-mcp-result.js";
import { withoutThinkingFrom } from "../thinking-signatures.js";
import type { ToolResultRecovery } from "./tool-result-recovery.js";

/** Keep editable source and fleet instruction versions intact; these tools bound their own output. */
export const VERBATIM_TOOL_RESULTS: ReadonlySet<string> = new Set(["skill_read", "list_fleet"]);
// History reads are exact evidence and keep their own offset-aware shortening elsewhere.
export const UNSHORTENED_TOOL_RESULTS = new Set([
  "read_history",
  "search_history",
  ...VERBATIM_TOOL_RESULTS,
]);

// A reused tool-call id belongs to the call just before its result.
export function verbatimToolResults(
  messages: Message[],
  servers: AgentRunRequest["verbatimMcpServers"],
  composio?: boolean,
): boolean[] {
  if (!servers && !composio) return [];
  const latestCalls = new Map<string, unknown>();
  return messages.map((message) => {
    if (message.role === "assistant")
      for (const part of message.content)
        if (part.type === "toolCall") latestCalls.set(part.id, part);
    if (message.role !== "toolResult") return false;
    const call = toolCallIdentity(latestCalls.get(message.toolCallId), message.toolName);
    return isVerbatimToolResult(call.name, call.arguments, servers, composio);
  });
}

/** Budget replayed tool text separately from the model's context window. */
export function projectReplayedToolResults(
  context: Context,
  recovery: ToolResultRecovery,
  budgetBytes: number,
  verbatimMcpServers: AgentRunRequest["verbatimMcpServers"],
  verbatimManagedResults?: boolean,
): Context {
  const verbatim = verbatimToolResults(
    context.messages,
    verbatimMcpServers,
    verbatimManagedResults,
  );

  let remaining = budgetBytes;
  let first = context.messages.length;
  const messages = [...context.messages];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]! as Message & { rakazoHistory?: boolean };
    if (
      message.role !== "toolResult" ||
      !message.rakazoHistory ||
      message.isError ||
      message.content.length !== 1 ||
      UNSHORTENED_TOOL_RESULTS.has(message.toolName) ||
      verbatim[index]
    )
      continue;
    const part = message.content[0];
    if (part?.type !== "text") continue;
    const bytes = Buffer.byteLength(part.text, "utf8");
    if (bytes <= remaining) {
      remaining -= bytes;
      continue;
    }

    // Reuse a notice that the context policy already attached to this result.
    const existing = recovery.notice(message.toolCallId);
    let notice = existing && part.text.startsWith(existing) ? existing : undefined;
    if (!notice) {
      const key = `replayed:${createHash("sha256").update(part.text).digest("hex")}`;
      notice = recovery.notice(key);
      if (!notice) {
        recovery.offer(key, part.text);
        notice = recovery.notice(key, part.text);
      }
    }
    if (!notice || Buffer.byteLength(notice, "utf8") >= bytes) continue;
    messages[index] = { ...message, content: [{ type: "text", text: notice }] };
    first = index;
  }
  return first === messages.length
    ? context
    : { ...context, messages: withoutThinkingFrom(messages, first) };
}
