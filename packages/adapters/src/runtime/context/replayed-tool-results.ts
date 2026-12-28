import { createHash } from "node:crypto";
import type { Context, Message } from "@earendil-works/pi-ai";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { isVerbatimMcpResult, toolCallIdentity } from "../../mcp/verbatim-mcp-result.js";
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
): boolean[] {
  if (!servers) return [];
  const latestCalls = new Map<string, unknown>();
  return messages.map((message) => {
    if (message.role === "assistant")
      for (const part of message.content)
        if (part.type === "toolCall") latestCalls.set(part.id, part);
    if (message.role !== "toolResult") return false;
    const call = toolCallIdentity(latestCalls.get(message.toolCallId), message.toolName);
    return isVerbatimMcpResult(call.name, call.arguments, servers);
  });
}

/** Reuse a notice that the context policy already attached, or store deterministically by content hash. */
function replayNotice(
  recovery: ToolResultRecovery,
  text: string,
  preferredKey?: string,
): string | undefined {
  const existing = preferredKey ? recovery.notice(preferredKey) : undefined;
  let notice = existing && text.startsWith(existing) ? existing : undefined;
  if (!notice) {
    const key = `replayed:${createHash("sha256").update(text).digest("hex")}`;
    notice = recovery.notice(key);
    if (!notice) {
      recovery.offer(key, text);
      notice = recovery.notice(key, text);
    }
  }
  return notice;
}

/** Budget replayed tool text separately from the model's context window. */
export function projectReplayedToolResults(
  context: Context,
  recovery: ToolResultRecovery,
  budgetBytes: number,
  verbatimMcpServers: AgentRunRequest["verbatimMcpServers"],
): Context {
  const verbatim = verbatimToolResults(context.messages, verbatimMcpServers);

  let remaining = budgetBytes;
  let first = context.messages.length;
  const messages = [...context.messages];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]! as Message & { rakazoHistory?: boolean };
    if (!message.rakazoHistory) continue;

    if (message.role === "assistant") {
      if (!message.content.some((part) => part.type === "toolCall")) continue;
      let changed = false;
      const content = [...message.content];
      for (let partIndex = content.length - 1; partIndex >= 0; partIndex--) {
        const part = content[partIndex]!;
        if (part.type === "text") {
          const bytes = Buffer.byteLength(part.text, "utf8");
          if (bytes <= remaining) {
            remaining -= bytes;
            continue;
          }
          const notice = replayNotice(recovery, part.text);
          if (!notice || Buffer.byteLength(notice, "utf8") >= bytes) continue;
          content[partIndex] = { ...part, text: notice };
          changed = true;
          continue;
        }
        if (part.type === "toolCall") {
          if (
            UNSHORTENED_TOOL_RESULTS.has(part.name) ||
            (verbatimMcpServers &&
              isVerbatimMcpResult(part.name, part.arguments, verbatimMcpServers))
          )
            continue;
          const serialized = JSON.stringify(part.arguments ?? {}) ?? "{}";
          const bytes = Buffer.byteLength(serialized, "utf8");
          if (bytes <= remaining) {
            remaining -= bytes;
            continue;
          }
          const notice = replayNotice(recovery, serialized);
          if (!notice) continue;
          const replacement = { _rakazoTruncated: notice };
          if (Buffer.byteLength(JSON.stringify(replacement), "utf8") >= bytes) continue;
          content[partIndex] = { ...part, arguments: replacement };
          changed = true;
        }
      }
      if (changed) {
        messages[index] = { ...message, content };
        first = index;
      }
      continue;
    }

    if (
      message.role !== "toolResult" ||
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

    const notice = replayNotice(recovery, part.text, message.toolCallId);
    if (!notice || Buffer.byteLength(notice, "utf8") >= bytes) continue;
    messages[index] = { ...message, content: [{ type: "text", text: notice }] };
    first = index;
  }
  return first === messages.length
    ? context
    : { ...context, messages: withoutThinkingFrom(messages, first) };
}
