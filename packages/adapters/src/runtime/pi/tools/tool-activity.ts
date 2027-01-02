import type { ConnectorTool } from "@rakazo/adapter-kit";
import type { BuiltinToolName } from "@rakazo/contracts";
import { argumentGiven, batchActions, humanizeToolName } from "@rakazo/core";
import { FIND_TOOL, USE_TOOL } from "../../../tools/builtin.tool-definition.js";
import { sanitizeSensitiveText } from "../pi-runtime-errors.js";
import { clipToolResultText } from "../pi-runtime-limits.js";

const ACTIVITY_DETAIL_LIMIT = 90;

const MAX_STEP_ACTIONS = 3;
const STEP_ACTION_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const BOT_READ_ONLY_KEYS = new Set(["bot_id", "instructions_offset", "instructionsOffset"]);

type DetailFn = (value: unknown) => string;
type ActivityFormatter = string | ((record: Record<string, unknown>, detail: DetailFn) => string);

/** User-friendly live activity text for every built-in tool. Exhaustive over BuiltinToolName. */
const BUILTIN_TOOL_ACTIVITY: Record<BuiltinToolName, ActivityFormatter> = {
  // Computer & browser
  computer_observe: "Looking at the screen",
  computer_act: "Operating the computer",
  browser_navigate: (r) => pageActivity("Opening page", r.url),
  browser_snapshot: "Reading the page",
  browser_act: "Using the page",
  browser_run: "Running a browser script",
  list_files: "Checking files",
  read_file: "Reading a file",
  write_file: "Writing a file",
  attach_file: (r) => (r.screenshot === true ? "Attaching a screenshot" : "Attaching a file"),
  shell: "Running a command",
  sandbox: "Running in a sandbox",
  user_computer_list: "Checking your computers",
  user_computer_shell: "Running on your computer",
  user_computer_observe: (r, d) => (r.app ? `Looking at ${d(r.app)}` : "Looking at your computer"),
  user_computer_act: (r, d) => (r.app ? `Using ${d(r.app)}` : "Using your computer"),
  open_path: "Opening a file",
  launch_app: (r, d) => (r.application ? `Opening ${d(r.application)}` : "Opening an app"),
  request_takeover: "Requesting control",

  // Conversation, approvals & secrets
  ask_user: "Asking you a question",
  connect_app: "Connecting an app",
  message_user: "Sending a message",
  request_secret: "Requesting a secret",
  generate_secret: "Generating a secret",
  list_secrets: "Checking saved secrets",
  secret_request: "Making an authenticated request",
  forget_secret: "Removing a secret",

  // Media, charts & pages
  render_plot: "Rendering a chart",
  show_products: "Showing products",
  save_page: (r) => {
    if (r.help === true) return "Reading the page kit reference";
    return r.list === true ? "Checking your pages" : "Writing the page code";
  },
  generate_image: "Generating an image",
  generate_video: "Generating video",

  // MCP, web & services
  add_mcp_server: (r, d) => `Connecting MCP server: ${d(r.name)}`,
  remove_mcp_server: (r, d) => `Removing MCP server: ${d(r.name)}`,
  web_search: "Searching the web",
  web_fetch: (r) => pageActivity("Reading", r.url),
  service_call: (r, d) => `Using service: ${d(r.service)}`,
  connect_credential_proxy: "Connecting a credential proxy",

  // Cloud agents & purchases
  cloud_agent_launch: "Starting a cloud agent",
  cloud_agent_status: "Checking cloud agent status",
  cloud_agent_reply: "Replying to cloud agent",
  cloud_agent_cancel: "Canceling cloud agent",
  request_purchase: "Requesting a purchase",
  purchase_status: "Checking purchase status",
  paid_request: "Making a paid request",

  // Memory, history & team chat
  remember: "Saving a note to memory",
  delete_shared_memory: (r, d) => `Deleting shared memory: ${d(r.path)}`,
  suggest_team_learning: "Suggesting a team learning",
  save_memory: "Saving to memory",
  recall_memory: (r) => {
    if (r.past === true) return r.query ? "Searching memory archive" : "Reading memory archive";
    return "Checking memory";
  },
  forget_memory: "Removing from memory",
  reflect_memory: "Reflecting on memory",
  search_history: "Searching chat history",
  read_history: "Reading chat history",
  read_meeting_transcript: "Reading meeting transcript",
  broadcast_team_chat_reply: "Replying in team chat",
  reply_business_chat: "Replying on Telegram",
  get_team_chat_message_link: "Getting message link",
  delete_team_chat_message: "Deleting team chat message",

  // Personal apps & device context
  list_calendars: "Checking calendars",
  list_calendar_events: "Checking calendar events",
  create_calendar_event: "Creating a calendar event",
  list_reminders: "Checking reminders",
  create_reminder: "Creating a reminder",
  complete_reminder: "Completing a reminder",
  phone_app_usage: "Checking phone usage",
  read_usage: "Checking usage",
  search_notes: "Searching notes",
  read_note: "Reading a note",
  create_note: "Creating a note",
  search_contacts: "Searching contacts",
  read_mac_messages: "Reading messages",
  send_mac_message: "Sending a message",
  search_mac_mail: "Searching Mail",
  read_mac_mail: "Reading Mail",
  draft_mac_mail: "Drafting an email",
  get_current_location: "Checking your location",

  // Email
  read_email: "Reading email",
  delete_email: "Deleting email",
  claim_email_address: "Setting up an email address",
  send_email: "Sending an email",

  // Work, scratchpad, collections & schedules
  task_catalog: "Checking tasks and skills",
  scratchpad_list: "Checking scratchpad",
  scratchpad_add: "Adding to scratchpad",
  scratchpad_update: "Updating scratchpad",
  scratchpad_remove: "Removing from scratchpad",
  collections: "Checking collections",
  save_collection: "Saving collection",
  workspace_calendar: "Checking workspace calendar",
  schedule_create: "Scheduling a routine",
  schedule_list: "Checking schedules",
  schedule_events: "Checking scheduled runs",
  schedule_update: "Updating schedule",
  schedule_cancel: "Canceling schedule",

  // Calls
  end_call: "Ending the call",
  call_user: "Calling you",
  place_call: "Placing a phone call",
  read_phone_call: "Reading call transcript",

  // Skills
  skill_read: (r, d) =>
    r.file ? `Reading ${d(r.file)} from ${d(r.name)}` : `Reading skill: ${d(r.name)}`,
  skill_manage: (r, d) => {
    const label = r.action === "create" ? "Creating skill" : "Updating skill";
    return `${label}: ${d(r.name ?? r.skillId ?? "skill")}`;
  },
  skill_delete: (r, d) => `Deleting skill: ${d(r.name ?? r.skillId)}`,

  // Subagents, bots, fleet & spaces
  run_subagent: (r, d) => `Delegating to helper: ${d(r.name)}`,
  stop_subagent: "Stopping helper",
  stop_teammate: "Stopping teammate",
  create_space: (r, d) => `Creating space: ${d(r.name)}`,
  spawn_bot: "Creating a bot",
  update_bot: (r) =>
    hasGivenField(r, BOT_READ_ONLY_KEYS) ? "Updating bot settings" : "Checking bot settings",
  list_bots: "Checking your bots",
  create_group: (r, d) => `Creating group: ${d(r.name)}`,
  update_group: (r, d) => `Updating group: ${d(r.group_name ?? r.name)}`,
  organize_bot: "Organizing the sidebar",
  set_child_instructions: "Rewriting a bot's instructions",
  set_child_bot_model: "Setting a bot's model",
  create_child_routine: (r, d) => `Scheduling routine: ${d(r.name)}`,
  archive_bot: "Archiving a bot",
  message_bot: "Messaging a bot",
  message_group: "Messaging a group",
  emit_event: "Publishing an event",
  update_preferences: (r) => (hasGivenField(r) ? "Updating preferences" : "Checking preferences"),
  suggest_approval_rule: "Suggesting an approval rule",
  diagnose: "Running diagnostics",
  feedback: "Sending feedback",

  // Agent connections
  connect_agent: "Requesting an agent connection",
  respond_agent_connection: "Responding to connection request",
  message_agent: "Messaging another agent",
};

/** Runtime-internal tools that are not part of BuiltinToolName. */
const INTERNAL_TOOL_ACTIVITY: Record<string, ActivityFormatter> = {
  [FIND_TOOL]: "Finding a tool",
  code_mode: "Running a script",
  enter_computer_mode: "Switching to computer mode",
  leave_computer_mode: "Finishing computer work",
  ask_bot: "Asking the bot",
  screen: "Looking at the screen",
  press_keys: "Pressing phone keys",
  wait_on_hold: "Waiting on hold",
  person_answered: "Continuing the call",
};

const TOOL_ACTIVITY: Record<string, ActivityFormatter> = {
  ...BUILTIN_TOOL_ACTIVITY,
  ...INTERNAL_TOOL_ACTIVITY,
};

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
  const formatter = Object.hasOwn(TOOL_ACTIVITY, toolName) ? TOOL_ACTIVITY[toolName] : undefined;
  if (formatter) {
    return typeof formatter === "string" ? formatter : formatter(record, formatActivityDetail);
  }
  const mcp = toolName.match(/^mcp__(.+?)__(.+)$/);
  if (mcp?.[1] && mcp[2]) return `Using ${mcp[1]}: ${humanizeToolName(mcp[2]).toLowerCase()}`;
  return `Using ${humanizeToolName(toolName).toLowerCase()}`;
}

function hasGivenField(record: Record<string, unknown>, ignore?: ReadonlySet<string>): boolean {
  return Object.entries(record).some(([key, value]) => !ignore?.has(key) && argumentGiven(value));
}

function formatActivityDetail(value: unknown): string {
  const text = sanitizeSensitiveText(String(value ?? ""))
    .replaceAll(/\s+/g, " ")
    .trim();
  return clipToolResultText(text, ACTIVITY_DETAIL_LIMIT);
}

/** Keep the site recognizable without showing a path, credentials or search terms. */
function pageActivity(action: string, value: unknown): string {
  const url = typeof value === "string" ? URL.parse(value) : null;
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:"))
    return action === "Reading" ? "Reading a page" : "Opening a page";
  return `${action} ${clipToolResultText(url.hostname.replace(/^www\./, ""), ACTIVITY_DETAIL_LIMIT)}`;
}
