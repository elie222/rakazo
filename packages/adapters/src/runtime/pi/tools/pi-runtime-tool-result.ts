import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { DEFAULT_CONTEXT_STRATEGY } from "@rakazo/adapter-kit";
import { isVerbatimMcpResult } from "../../../mcp/verbatim-mcp-result.js";
import { shortenToolResultText } from "../../context/context-selection.js";
import { VERBATIM_TOOL_RESULTS } from "../../context/runtime-context.js";
import { clipToolResultText, TOOL_RESULT_TEXT_LIMIT } from "../pi-runtime-limits.js";

export function serializeToolResult(
  result: unknown,
  strategy: AgentRunRequest["contextStrategy"],
  name: string,
  args: Record<string, unknown>,
  verbatimMcpServers?: AgentRunRequest["verbatimMcpServers"],
  offerRecovery?: (text: string, shortening: boolean) => string | undefined,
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
