import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { DEFAULT_CONTEXT_STRATEGY } from "@rakazo/adapter-kit";
import { isVerbatimToolResult } from "../../../mcp/verbatim-mcp-result.js";
import { shortenToolResultText } from "../../context/context-selection.js";
import { VERBATIM_TOOL_RESULTS } from "../../context/replayed-tool-results.js";
import { shortenJsonLists } from "../../context/shorten-lists.js";
import {
  clipToolResultContent,
  clipToolResultText,
  TOOL_RESULT_TEXT_LIMIT,
} from "../pi-runtime-limits.js";

type ResultHandling = "script" | ((text: string, shortening: boolean) => string | undefined);

export function serializeToolResult(
  result: unknown,
  strategy: AgentRunRequest["contextStrategy"],
  name: string,
  args: Record<string, unknown>,
  verbatimMcpServers?: AgentRunRequest["verbatimMcpServers"],
  handling?: ResultHandling,
  verbatimManagedResults?: boolean,
) {
  try {
    const text = JSON.stringify(result);
    if (!text) return "ok";
    // Code Mode enforces its own hard limit before forwarding a complete page to the sandbox.
    if (handling === "script") return text;
    // skill-tools.ts already bounds skill content; the context budget selector may still shorten it.
    if (
      VERBATIM_TOOL_RESULTS.has(name) ||
      isVerbatimToolResult(name, args, verbatimMcpServers, verbatimManagedResults)
    )
      return text;
    const shortening = text.length > TOOL_RESULT_TEXT_LIMIT;
    const recoveryNotice = handling?.(text, shortening);
    if (!shortening) return text;
    if ((strategy ?? DEFAULT_CONTEXT_STRATEGY) === "current" && !recoveryNotice)
      return clipToolResultText(text);
    const shortened = shortenToolResultText(
      text,
      TOOL_RESULT_TEXT_LIMIT,
      { name, arguments: args },
      { recoveryNotice },
    );
    if (shortened.length <= TOOL_RESULT_TEXT_LIMIT) return shortened;
    // Ids and other short fields are never cut, so a long list of them is still over the limit.
    const lead = recoveryNotice ? `${recoveryNotice}\n` : "";
    const lists = shortenJsonLists(
      shortened.slice(lead.length),
      TOOL_RESULT_TEXT_LIMIT - lead.length,
    );
    return lists === undefined ? shortened : lead + lists;
  } catch (error) {
    if (handling === "script") throw error;
    return "ok";
  }
}

export function boundAgentToolResult<T>(
  result: AgentToolResult<T>,
  handling?: ResultHandling,
): AgentToolResult<T> {
  if (handling === "script" || !result || !Array.isArray(result.content)) return result;
  let notice: string | undefined;
  if (handling) {
    const original = result.content
      .filter((part) => part.type === "text")
      .map((part) => String(part.text));
    const shortening =
      original.reduce((length, part) => length + part.length, 0) > TOOL_RESULT_TEXT_LIMIT;
    notice = handling(original.join("\n"), shortening);
  }
  const content = clipToolResultContent(
    result.content,
    notice ? TOOL_RESULT_TEXT_LIMIT - notice.length - 1 : undefined,
  );
  return { ...result, content: notice ? [{ type: "text", text: notice }, ...content] : content };
}
