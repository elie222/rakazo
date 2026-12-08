import type { BuiltinToolName } from "@rakazo/contracts";

/**
 * Semantic icon names for tools across Web (Lucide) and Mobile (SF Symbols / Ionicons).
 * Every built-in tool maps to one of these, and external/MCP/plugin tools fall back to
 * keyword matching on their name before defaulting to `"wrench"`.
 */
export type ToolIconName =
  | "terminal"
  | "monitor"
  | "globe"
  | "search"
  | "file-text"
  | "folder"
  | "mail"
  | "calendar"
  | "check-square"
  | "kanban"
  | "clock"
  | "image"
  | "video"
  | "bar-chart"
  | "layout"
  | "brain"
  | "key"
  | "plug"
  | "bot"
  | "message"
  | "pen-line"
  | "phone"
  | "shopping-bag"
  | "sparkles"
  | "sliders"
  | "wrench";

/** Every built-in tool mapped to a semantic icon, type-checked against BuiltinToolName. */
export const BUILTIN_TOOL_ICONS: Readonly<Record<BuiltinToolName, ToolIconName>> = {
  // Computer & shell
  computer_observe: "monitor",
  computer_act: "monitor",
  user_computer_list: "monitor",
  user_computer_shell: "terminal",
  user_computer_observe: "monitor",
  user_computer_act: "monitor",
  launch_app: "monitor",
  phone_app_usage: "bar-chart",
  connect_credential_proxy: "key",
  show_products: "shopping-bag",
  suggest_team_learning: "sparkles",
  schedule_events: "calendar",
  routine_items: "clock",
  place_call: "phone",
  read_phone_call: "phone",
  request_takeover: "monitor",
  shell: "terminal",

  // Browser & web
  browser_navigate: "globe",
  browser_snapshot: "globe",
  browser_act: "globe",
  web_fetch: "globe",
  web_search: "search",

  // Files & documents
  list_files: "folder",
  attach_file: "folder",
  read_file: "file-text",
  write_file: "file-text",
  open_path: "file-text",
  search_history: "search",
  read_history: "file-text",

  // Communication & people
  ask_user: "message",
  message_user: "message",
  message_bot: "message",
  post_to_group: "message",
  message_agent: "message",
  feedback: "message",
  call_user: "phone",
  end_call: "phone",
  read_meeting_transcript: "phone",

  // Email
  read_email: "mail",
  send_email: "mail",
  delete_email: "mail",
  claim_email_address: "mail",

  // Calendar & reminders
  list_calendars: "calendar",
  list_calendar_events: "calendar",
  create_calendar_event: "calendar",
  list_reminders: "check-square",
  create_reminder: "check-square",
  complete_reminder: "check-square",

  // Tasks, scratchpad, board
  task_catalog: "check-square",
  scratchpad_list: "check-square",
  scratchpad_add: "check-square",
  scratchpad_update: "check-square",
  scratchpad_complete: "check-square",
  scratchpad_remove: "check-square",
  board_tickets: "kanban",
  ticket_get: "kanban",
  ticket_create: "kanban",
  ticket_update: "kanban",
  ticket_comment: "kanban",

  // Routines & schedules
  schedule_create: "clock",
  schedule_list: "clock",
  schedule_update: "clock",
  schedule_cancel: "clock",
  create_child_routine: "clock",

  // Media, plots, pages
  generate_image: "image",
  generate_video: "video",
  render_plot: "bar-chart",
  save_page: "layout",

  // Memory
  remember: "brain",
  save_memory: "brain",
  recall_memory: "brain",
  forget_memory: "brain",
  reflect_memory: "brain",
  delete_shared_memory: "brain",

  // Secrets & vault
  request_secret: "key",
  generate_secret: "key",
  list_secrets: "key",
  secret_request: "key",
  forget_secret: "key",

  // Integrations & MCP
  connect_app: "plug",
  add_mcp_server: "plug",
  remove_mcp_server: "plug",
  service_call: "plug",
  connect_agent: "plug",
  respond_agent_connection: "plug",

  // Purchases
  request_purchase: "shopping-bag",
  purchase_status: "shopping-bag",
  paid_request: "shopping-bag",

  // Skills & cloud agents
  skill_read: "sparkles",
  skill_create: "sparkles",
  skill_update: "sparkles",
  skill_delete: "sparkles",
  cloud_agent_launch: "sparkles",
  cloud_agent_status: "sparkles",
  cloud_agent_reply: "sparkles",
  cloud_agent_cancel: "sparkles",

  // Bots & fleet
  run_subagent: "bot",
  create_space: "bot",
  spawn_bot: "bot",
  update_bot: "bot",
  archive_bot: "bot",
  handoff_to_bot: "bot",
  list_fleet: "bot",
  create_group: "bot",
  update_group: "bot",
  organize_bot: "bot",
  set_child_instructions: "bot",
  set_child_bot_model: "bot",

  // Preferences
  update_preferences: "sliders",
};

const ACRONYMS = new Set([
  "ai",
  "api",
  "csv",
  "dm",
  "html",
  "http",
  "https",
  "id",
  "json",
  "mcp",
  "oauth",
  "pdf",
  "pr",
  "sql",
  "svg",
  "ui",
  "url",
]);

function titleCaseSegment(raw: string): string {
  const words = raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return raw.trim();
  return words
    .map((word) => {
      const lower = word.toLowerCase();
      if (ACRONYMS.has(lower)) return lower.toUpperCase();
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(" ");
}

function parseMcpToolName(value: string): [string, string] | null {
  if (!value.startsWith("mcp__")) return null;
  const sep = value.indexOf("__", 5);
  if (sep <= 5 || sep >= value.length - 2) return null;
  return [value.slice(5, sep), value.slice(sep + 2)];
}

/**
 * Turns a raw tool identifier into a crisp, human-readable label:
 * - `draft_tweet` -> `"Draft Tweet"`
 * - `mcp__brex__list_expenses` -> `"Brex: List Expenses"`
 * - `brex: list_expenses` -> `"Brex: List Expenses"`
 */
export function formatToolDisplayName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) return "";
  const mcpParts = parseMcpToolName(trimmed);
  if (mcpParts) {
    return `${titleCaseSegment(mcpParts[0])}: ${titleCaseSegment(mcpParts[1])}`;
  }
  const colonIndex = trimmed.indexOf(":");
  if (colonIndex > 0 && colonIndex < trimmed.length - 1) {
    const left = trimmed.slice(0, colonIndex).trim();
    const right = trimmed.slice(colonIndex + 1).trim();
    if (left && right) {
      return `${titleCaseSegment(left)}: ${titleCaseSegment(right)}`;
    }
  }
  return titleCaseSegment(trimmed);
}

const KEYWORD_ICON_RULES: ReadonlyArray<readonly [RegExp, ToolIconName]> = [
  [/\b(drafts?|compose|author)\b/i, "pen-line"],
  [/\b(emails?|mail|gmail|outlook|inbox)\b/i, "mail"],
  [/\b(calendars?|events?|schedules?|routines?|cron)\b/i, "calendar"],
  [
    /\b(tweets?|twitter|x|slack|discord|telegram|chat|messages?|repl(?:y|ies)|comments?|posts?|dms?)\b/i,
    "message",
  ],
  [/\b(search|find|lookup|query|grep)\b/i, "search"],
  [/\b(images?|photos?|pictures?|svg|draw|icons?|avatars?|illustrations?)\b/i, "image"],
  [/\b(videos?|clips?|movies?|render_video)\b/i, "video"],
  [/\b(charts?|plots?|graphs?|diagrams?)\b/i, "bar-chart"],
  [/\b(pages?|layouts?|slides?|decks?)\b/i, "layout"],
  [/\b(tickets?|issues?|boards?|linear|jira|kanban)\b/i, "kanban"],
  [/\b(reminders?|todos?|tasks?|scratchpad|checklists?)\b/i, "check-square"],
  [
    /\b(purchases?|buy|pay|paid|payments?|expenses?|invoices?|billing|receipts?|spend)\b/i,
    "shopping-bag",
  ],
  [/\b(secrets?|passwords?|tokens?|vault|credentials?|auth|keys?)\b/i, "key"],
  [/\b(memor(?:y|ies)|remember|recall|reflect)\b/i, "brain"],
  [/\b(shell|bash|terminal|commands?|cmd|exec)\b/i, "terminal"],
  [/\b(browser|web|urls?|http|https|fetch|scrape|crawl|navigate)\b/i, "globe"],
  [/\b(computers?|screens?|desktop|windows?|apps?|click|type|observe|takeover)\b/i, "monitor"],
  [/\b(folders?|director(?:y|ies)|attach|upload|download|list_files)\b/i, "folder"],
  [/\b(files?|docs?|documents?|pdfs?|notes?|read|write|edit|transcripts?|history)\b/i, "file-text"],
  [/\b(calls?|phone|voice|meetings?|audio)\b/i, "phone"],
  [/\b(skills?|cloud_agent)\b/i, "sparkles"],
  [/\b(bots?|agents?|subagents?|fleet|groups?|spaces?|handoff)\b/i, "bot"],
  [/\b(mcp|connect|plugins?|servers?|services?|integrations?)\b/i, "plug"],
  [/\b(preferences?|settings?|config)\b/i, "sliders"],
];

/** Picks a semantic icon for any built-in, MCP, or custom tool name. */
export function toolIconForName(toolName: string): ToolIconName {
  const trimmed = toolName.trim();
  if (!trimmed) return "wrench";
  if (trimmed in BUILTIN_TOOL_ICONS) {
    return BUILTIN_TOOL_ICONS[trimmed as BuiltinToolName];
  }
  const normalized = trimmed
    .replace(/^mcp__/, "")
    .replace(/__+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_:/-]+/g, " ");
  for (const [pattern, icon] of KEYWORD_ICON_RULES) {
    if (pattern.test(normalized)) return icon;
  }
  return "wrench";
}

const ACTIVITY_PREFIX_ICONS: ReadonlyArray<readonly [RegExp, ToolIconName]> = [
  [/^Searching\b/i, "search"],
  [/^Finding a tool\b/i, "search"],
  [/^Running on your computer:/i, "terminal"],
  [/^Running:/i, "terminal"],
  [/^Looking at\b/i, "monitor"],
  [/^Operating the computer\b/i, "monitor"],
  [/^Opening page:/i, "globe"],
  [/^Reading the page\b/i, "globe"],
  [/^Reading page:/i, "globe"],
  [/^Using the page\b/i, "globe"],
  [/^Reading skill:/i, "sparkles"],
  [/^(Creating|Updating|Deleting) skill:/i, "sparkles"],
  [/^Reading\b/i, "file-text"],
  [/^Writing the page code\b/i, "layout"],
  [/^Checking your pages\b/i, "layout"],
  [/^Writing\b/i, "file-text"],
  [/^Opening\b/i, "file-text"],
  [/^Listing\b/i, "folder"],
  [/^Attaching\b/i, "folder"],
  [/^Rendering a chart\b/i, "bar-chart"],
  [/^(Connecting|Removing) MCP server:/i, "plug"],
  [/^Using service:/i, "plug"],
  [
    /^(Delegating to helper|Checking your bots|Creating space|Creating group|Updating group|Organizing the sidebar|Rewriting a bot|Setting a bot)/i,
    "bot",
  ],
  [/^Scheduling routine:/i, "clock"],
  [/^(Saving a note to memory|Deleting shared memory)/i, "brain"],
];

const RAW_TOOL_USING_PATTERN = /^Using\s+([a-zA-Z0-9_.:/-]+(?:\s*:\s*[a-zA-Z0-9_.-]+)?)$/;

const REDACTED_COMMAND_ACTIVITIES: ReadonlyArray<readonly [RegExp, ToolIconName, string]> = [
  [/^Running on your computer:/i, "terminal", "Running on your computer"],
  [/^Running:/i, "terminal", "Running command"],
  [/^Deleting shared memory:/i, "brain", "Deleting shared memory"],
];

const FILE_PATH_ACTIVITY_RULES: ReadonlyArray<readonly [RegExp, ToolIconName, string]> = [
  [/^Reading\s+(.+)$/i, "file-text", "Reading file"],
  [/^Writing\s+(.+)$/i, "file-text", "Writing file"],
  [/^Listing\s+(.+)$/i, "folder", "Listing files"],
  [/^Attaching\s+(.+)$/i, "folder", "Attaching file"],
  [/^Opening\s+(.+)$/i, "file-text", "Opening file"],
];

const PRESERVED_NON_PATH_PREFIXES =
  /^(?:Opening page:|Reading the page\b|Reading page:|Reading skill:|Reading the page kit reference\b|Writing the page code\b)/i;

/** True when a trailing activity argument looks like a filesystem path or filename rather than prose. */
function looksLikeFilePath(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed === "." || trimmed === "..") return true;
  return (
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.startsWith("~") ||
    trimmed.startsWith(".") ||
    /\.[a-z0-9]{1,8}$/i.test(trimmed)
  );
}

export const ACTIVITY_TIMER_SHOW_MS = 5_000;
export const ACTIVITY_STILL_WORKING_MS = 20_000;

/**
 * Formats elapsed time for a long-running live tool activity so users know it is still working:
 * - `< 5s`: `null` (fast tools stay uncluttered)
 * - `5s..19s`: `"12s"`
 * - `>= 20s`: `"Still working (34s)"` (or `"Still working (1m 5s)"` once >= 60s)
 */
export function formatActivityElapsed(elapsedMs: number): string | null {
  if (!Number.isFinite(elapsedMs) || elapsedMs < ACTIVITY_TIMER_SHOW_MS) return null;
  const totalSeconds = Math.floor(elapsedMs / 1000);
  const time =
    totalSeconds < 60
      ? `${totalSeconds}s`
      : `${Math.floor(totalSeconds / 60)}m ${totalSeconds % 60}s`;
  return elapsedMs >= ACTIVITY_STILL_WORKING_MS ? `Still working (${time})` : time;
}

export type ToolActivityPresentation = {
  /** Semantic icon to render before the label, or `null` for plain non-tool states like "Thinking…". */
  icon: ToolIconName | null;
  /** Cleaned display text (e.g. "Using draft_tweet" -> "Draft Tweet"). */
  text: string;
};

/**
 * Formats a live activity or tool step label for display with a matching icon:
 * - `"Using draft_tweet"` -> `{ icon: "pen-line", text: "Draft Tweet" }`
 * - `"Using brex: list_expenses"` -> `{ icon: "shopping-bag", text: "Brex: List Expenses" }`
 * - `"Running: cd ~/..."` -> `{ icon: "terminal", text: "Running command" }`
 * - `"Reading notes/plan.md"` -> `{ icon: "file-text", text: "Reading file" }`
 * - `"Searching the web: foo"` -> `{ icon: "search", text: "Searching the web: foo" }`
 * - `"Thinking…"` -> `{ icon: null, text: "Thinking…" }`
 */
export function formatActivityPresentation(label: string): ToolActivityPresentation {
  const trimmed = label.trim();
  if (!trimmed) return { icon: null, text: "" };
  if (/^Thinking\b/i.test(trimmed)) {
    return { icon: null, text: trimmed };
  }
  const rawUsing = trimmed.match(RAW_TOOL_USING_PATTERN);
  if (rawUsing) {
    const rawTool = rawUsing[1]!;
    // Only strip "Using " when the target looks like an identifier (snake_case, camelCase,
    // mcp__..., or server: tool_name) rather than a human app name like "Using Chrome".
    const looksLikeIdentifier =
      rawTool.includes("_") ||
      rawTool.includes(":") ||
      rawTool.includes("-") ||
      /[a-z][A-Z]/.test(rawTool) ||
      rawTool === rawTool.toLowerCase();
    if (looksLikeIdentifier) {
      return {
        icon: toolIconForName(rawTool),
        text: formatToolDisplayName(rawTool),
      };
    }
    return { icon: toolIconForName(rawTool), text: trimmed };
  }
  for (const [pattern, icon, text] of REDACTED_COMMAND_ACTIVITIES) {
    if (pattern.test(trimmed)) {
      return { icon, text };
    }
  }
  if (!PRESERVED_NON_PATH_PREFIXES.test(trimmed)) {
    for (const [pattern, icon, text] of FILE_PATH_ACTIVITY_RULES) {
      const match = trimmed.match(pattern);
      if (match && looksLikeFilePath(match[1]!)) {
        return { icon, text };
      }
    }
  }
  for (const [pattern, icon] of ACTIVITY_PREFIX_ICONS) {
    if (pattern.test(trimmed)) {
      return { icon, text: trimmed };
    }
  }
  // Plain snake_case step labels (e.g. "draft_tweet" in ToolSteps).
  if (/^[a-z0-9]+(?:_[a-z0-9]+)+$/i.test(trimmed) || parseMcpToolName(trimmed) !== null) {
    return {
      icon: toolIconForName(trimmed),
      text: formatToolDisplayName(trimmed),
    };
  }
  // Routine run status ("Running Morning Brief…") has no tool icon; other tool labels get keyword matching.
  if (
    trimmed.startsWith("Running") &&
    /\s/.test(trimmed[7] ?? "") &&
    trimmed.endsWith("…") &&
    trimmed.slice(8, -1).trim().length > 0
  ) {
    return { icon: null, text: trimmed };
  }
  return { icon: toolIconForName(trimmed), text: trimmed };
}
