import type { ConnectorTool } from "@rakazo/adapter-kit";
import { toolRequiresApproval } from "@rakazo/core";
import { builtinAgentTools } from "../../../tools/builtin.tool-definition.js";
import { SCHEDULE_TOOL_NAMES } from "../../../tools/schedule-tools.js";

/** Tools that can change the page a sibling page action would type into. */
const PAGE_CHANGING_TOOL_NAMES = new Set([
  "computer_act",
  "open_path",
  "launch_app",
  "browser_navigate",
  "browser_act",
]);

/**
 * Pi runs a turn's tool calls concurrently by default, so a batch that
 * creates a routine and lists routines can read the list before the row
 * exists. Pi runs the whole batch in order when any call in it is
 * sequential. Remember also needs this to avoid competing revision writes, request_secret
 * so a sibling request cannot start after one pauses for its card and share its answer, and the
 * page and desktop tools so a page action is gated against the page it will act on, never one
 * a sibling is about to change. A handoff passes on files and work its siblings may still write.
 * An action that can ask first needs it because a resumed concurrent batch runs only the call
 * that paused, so a second action still waiting to ask would never run.
 */
export function runsInOrder(tool: ConnectorTool): boolean {
  const viaConnector = !builtinAgentTools.some((builtin) => builtin.name === tool.name);
  return (
    (viaConnector && !tool.toolDiscovery) ||
    SCHEDULE_TOOL_NAMES.has(tool.name) ||
    tool.name === "remember" ||
    tool.name === "message_group" ||
    tool.name === "request_secret" ||
    PAGE_CHANGING_TOOL_NAMES.has(tool.name) ||
    toolRequiresApproval(tool.name, viaConnector, tool.readOnly)
  );
}
