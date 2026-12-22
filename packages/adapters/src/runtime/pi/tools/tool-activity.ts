import type { ConnectorTool } from "@rakazo/adapter-kit";
import { batchActions, humanizeToolName, SKILL_MANAGE_ACTIONS } from "@rakazo/core";
import { FIND_TOOL, USE_TOOL } from "../../../tools/builtin.tool-definition.js";
import { sanitizeSensitiveText } from "../pi-runtime-errors.js";
import { clipToolResultText } from "../pi-runtime-limits.js";

const ACTIVITY_DETAIL_LIMIT = 90;

const MAX_STEP_ACTIONS = 3;
const STEP_ACTION_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * What a call's steps show: the actions a batch runs, else the tool's label. Empty when neither
 * applies, so callers fall back to the tool name.
 */
export function connectorStepNames(tool: ConnectorTool | undefined, args: unknown): string[] {
  const actions = batchStepActions(tool, args);
  if (actions.length > 0) return actions;
  return tool?.label ? [tool.label] : [];
}

/** The model writes these names, so show only a few that look like tool names. */
function batchStepActions(tool: ConnectorTool | undefined, args: unknown): string[] {
  if (!tool?.batch) return [];
  const { actions, complete } = batchActions(tool.batch, args);
  if (!complete || actions.length > MAX_STEP_ACTIONS) return [];
  if (!actions.every((action) => STEP_ACTION_NAME.test(action))) return [];
  return actions.map(humanizeToolName);
}

const skillManageActions: ReadonlySet<string> = new Set(SKILL_MANAGE_ACTIONS);

/** One human-readable line describing a tool call, shown live in the thread. */
export function describeToolActivity(
  toolName: string,
  args: unknown,
  findTool?: (name: string) => ConnectorTool | undefined,
): string {
  const record = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  if (toolName === USE_TOOL)
    return describeToolActivity(String(record.name), record.arguments, findTool);
  const tool = findTool?.(toolName);
  const actions = batchStepActions(tool, args);
  if (actions.length > 0) return `Using ${actions.join(", ")}`;
  if (tool?.label) return tool.label;
  if (toolName === FIND_TOOL) return "Finding a tool";
  const detail = (value: unknown): string => {
    const text = sanitizeSensitiveText(String(value ?? ""))
      .replaceAll(/\s+/g, " ")
      .trim();
    return clipToolResultText(text, ACTIVITY_DETAIL_LIMIT);
  };
  if (toolName === "shell") return "Running a command";
  if (toolName === "user_computer_shell") return "Running on your computer";
  if (toolName === "user_computer_observe") return `Looking at ${detail(record.app)}`;
  if (toolName === "user_computer_act") return `Using ${detail(record.app)}`;
  if (toolName === "read_file") return "Reading a file";
  if (toolName === "write_file") return "Writing a file";
  if (toolName === "list_files") return "Checking files";
  if (toolName === "attach_file")
    return record.screenshot === true ? "Attaching a screenshot" : "Attaching a file";
  if (toolName === "open_path") return "Opening a file";
  if (toolName === "render_plot") return "Rendering a chart";
  if (toolName === "show_products") return "Showing products";
  if (toolName === "save_page") {
    if (record.help === true) return "Reading the page kit reference";
    return record.list === true ? "Checking your pages" : "Writing the page code";
  }
  if (toolName === "add_mcp_server") return `Connecting MCP server: ${detail(record.name)}`;
  if (toolName === "remove_mcp_server") return `Removing MCP server: ${detail(record.name)}`;
  if (toolName === "computer_observe") return "Looking at the screen";
  if (toolName === "browser_navigate") return pageActivity("Opening page", record.url);
  if (toolName === "browser_snapshot") return "Reading the page";
  if (toolName === "browser_act") return "Using the page";
  if (toolName === "computer_act") return "Operating the computer";
  if (toolName === "run_subagent") return `Delegating to helper: ${detail(record.name)}`;
  if (toolName === "create_space") return `Creating space: ${detail(record.name)}`;
  if (toolName === "list_fleet") return "Checking your bots";
  if (toolName === "create_group") return `Creating group: ${detail(record.name)}`;
  if (toolName === "update_group")
    return `Updating group: ${detail(record.group_name ?? record.name)}`;
  if (toolName === "organize_bot") return "Organizing the sidebar";
  if (toolName === "set_child_instructions") return "Rewriting a bot's instructions";
  if (toolName === "set_child_bot_model") return "Setting a bot's model";
  if (toolName === "create_child_routine") return `Scheduling routine: ${detail(record.name)}`;
  if (toolName === "remember") return "Saving a note to memory";
  if (toolName === "recall_memory" && record.past === true)
    return record.query ? "Searching memory archive" : "Reading memory archive";
  if (toolName === "delete_shared_memory") return `Deleting shared memory: ${detail(record.path)}`;
  if (toolName === "suggest_team_learning") return "Suggesting a team learning";
  if (toolName === "web_search") return "Searching the web";
  if (toolName === "web_fetch") return pageActivity("Reading", record.url);
  if (toolName === "service_call") return `Using service: ${detail(record.service)}`;
  if (toolName === "skill_read")
    return record.file
      ? `Reading ${detail(record.file)} from ${detail(record.name)}`
      : `Reading skill: ${detail(record.name)}`;
  if (toolName === "skills_list") return "Listing skills";
  if (toolName === "skill_delete")
    return `Deleting skill: ${detail(record.name ?? record.skillId)}`;
  if (toolName === "skill_manage") {
    const operations = Array.isArray(record.operations) ? record.operations : [];
    const first = operations[0];
    const name =
      first && typeof first === "object" ? (first as { name?: unknown }).name : undefined;
    const actions = [
      ...new Set(
        operations
          .map((operation) =>
            operation && typeof operation === "object"
              ? (operation as { action?: unknown }).action
              : undefined,
          )
          // Only known actions: the activity is recorded before the call is validated.
          .filter(
            (action): action is string =>
              typeof action === "string" && skillManageActions.has(action),
          ),
      ),
    ];
    // One name describes the batch only when it holds one action on one skill.
    if (operations.length > 1) {
      const kinds = actions.length ? ` (${actions.join(", ")})` : "";
      return `Updating skills: ${operations.length} operations${kinds}`;
    }
    if (actions[0] === "create") return `Creating skill: ${detail(name ?? "skill")}`;
    return `Updating skill: ${detail(name ?? "skill")}`;
  }
  const mcp = toolName.match(/^mcp__(.+?)__(.+)$/);
  if (mcp) return `Using ${mcp[1]}: ${mcp[2]}`;
  return `Using ${toolName}`;
}

/** Keep the site recognizable without showing a path, credentials or search terms. */
function pageActivity(action: string, value: unknown): string {
  const url = typeof value === "string" ? URL.parse(value) : null;
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:"))
    return action === "Reading" ? "Reading a page" : "Opening a page";
  return `${action} ${clipToolResultText(url.hostname.replace(/^www\./, ""), ACTIVITY_DETAIL_LIMIT)}`;
}
