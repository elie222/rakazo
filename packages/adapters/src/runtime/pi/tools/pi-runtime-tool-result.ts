import type { AgentRunRequest } from "@autobots/adapter-kit";
import { DEFAULT_CONTEXT_STRATEGY } from "@autobots/adapter-kit";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { isVerbatimMcpResult } from "../../../mcp/verbatim-mcp-result.js";
import { shortenToolResultText } from "../../context/context-selection.js";
import { VERBATIM_TOOL_RESULTS } from "../../context/runtime-context.js";
import {
  clipToolResultContent,
  clipToolResultText,
  TOOL_RESULT_TEXT_LIMIT,
} from "../pi-runtime-limits.js";

type OfferRecovery = (text: string, shortening: boolean) => string | undefined;

export function serializeToolResult(
  result: unknown,
  strategy: AgentRunRequest["contextStrategy"],
  name: string,
  args: Record<string, unknown>,
  verbatimMcpServers?: AgentRunRequest["verbatimMcpServers"],
  offerRecovery?: OfferRecovery,
) {
  try {
    const text = JSON.stringify(result);
    if (!text) return "ok";
    // skill-tools.ts already bounds skill content; the context budget selector may still shorten it.
    if (VERBATIM_TOOL_RESULTS.has(name) || isVerbatimMcpResult(name, args, verbatimMcpServers))
      return text;
    const shortening = text.length > TOOL_RESULT_TEXT_LIMIT;
    const recoveryNotice = offerRecovery?.(text, shortening);
    if (!shortening) return text;
    return (strategy ?? DEFAULT_CONTEXT_STRATEGY) === "current" && !recoveryNotice
      ? clipToolResultText(text)
      : shortenToolResultText(
          text,
          TOOL_RESULT_TEXT_LIMIT,
          { name, arguments: args },
          { recoveryNotice },
        );
  } catch {
    return "ok";
  }
}

export function boundAgentToolResult<T>(
  result: AgentToolResult<T>,
  offerRecovery?: OfferRecovery,
): AgentToolResult<T> {
  if (!result || !Array.isArray(result.content)) return result;
  let notice: string | undefined;
  if (offerRecovery) {
    const original = result.content
      .filter((part) => part.type === "text")
      .map((part) => String(part.text));
    const shortening =
      original.reduce((length, part) => length + part.length, 0) > TOOL_RESULT_TEXT_LIMIT;
    notice = offerRecovery(original.join("\n"), shortening);
  }
  const content = clipToolResultContent(
    result.content,
    notice ? TOOL_RESULT_TEXT_LIMIT - notice.length - 1 : undefined,
  );
  return { ...result, content: notice ? [{ type: "text", text: notice }, ...content] : content };
}
