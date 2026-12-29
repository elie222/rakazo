import * as z from "zod";

/** Fleet management tools. Only list_bots is read-only. */
export const FLEET_TOOL_NAMES = [
  "list_bots",
  "create_group",
  "update_group",
  "organize_bot",
  "set_child_instructions",
  "set_child_bot_model",
  "create_child_routine",
] as const;

export const FLEET_WRITE_TOOL_NAMES = FLEET_TOOL_NAMES.filter(
  (name): name is Exclude<(typeof FLEET_TOOL_NAMES)[number], "list_bots"> => name !== "list_bots",
);

/** What a feedback report is about, and how long its description may be. */
export const FEEDBACK_KINDS = ["bug", "feedback"] as const;
export const FEEDBACK_DESCRIPTION_MAX_LENGTH = 2_000;

/** Built-in tool names a bot may disable. Kept aligned with the adapter tool list. */
export const BUILTIN_TOOL_NAMES = [
  "computer_observe",
  "computer_act",
  "browser_navigate",
  "browser_snapshot",
  "browser_act",
  "browser_run",
  "list_files",
  "read_file",
  "write_file",
  "attach_file",
  "shell",
  "sandbox",
  "user_computer_list",
  "user_computer_shell",
  "user_computer_observe",
  "user_computer_act",
  "open_path",
  "launch_app",
  "request_takeover",
  "ask_user",
  "connect_app",
  "message_user",
  "request_secret",
  "generate_secret",
  "list_secrets",
  "secret_request",
  "forget_secret",
  "render_plot",
  "show_products",
  "save_page",
  "generate_image",
  "generate_video",
  "add_mcp_server",
  "remove_mcp_server",
  "remember",
  "delete_shared_memory",
  "suggest_team_learning",
  "web_search",
  "web_fetch",
  "service_call",
  "cloud_agent_launch",
  "cloud_agent_status",
  "cloud_agent_reply",
  "cloud_agent_cancel",
  "request_purchase",
  "purchase_status",
  "paid_request",
  "connect_credential_proxy",
  "search_history",
  "read_history",
  "read_meeting_transcript",
  "broadcast_team_chat_reply",
  "reply_business_chat",
  "get_team_chat_message_link",
  "delete_team_chat_message",
  "list_calendars",
  "list_calendar_events",
  "create_calendar_event",
  "list_reminders",
  "create_reminder",
  "complete_reminder",
  "phone_app_usage",
  "read_usage",
  "search_notes",
  "search_contacts",
  "read_note",
  "create_note",
  "read_mac_messages",
  "send_mac_message",
  "search_mac_mail",
  "read_mac_mail",
  "draft_mac_mail",
  "get_current_location",
  "read_email",
  "delete_email",
  "claim_email_address",
  "send_email",
  "save_memory",
  "recall_memory",
  "forget_memory",
  "reflect_memory",
  "task_catalog",
  "scratchpad_list",
  "scratchpad_add",
  "scratchpad_update",
  "scratchpad_remove",
  "collections",
  "save_collection",
  "workspace_calendar",
  "schedule_create",
  "schedule_list",
  "schedule_events",
  "schedule_update",
  "schedule_cancel",
  "end_call",
  "call_user",
  "place_call",
  "read_phone_call",
  "skill_read",
  "skill_manage",
  "skill_delete",
  "run_subagent",
  "stop_subagent",
  "create_space",
  "spawn_bot",
  "update_bot",
  ...FLEET_TOOL_NAMES,
  "archive_bot",
  "message_bot",
  "message_group",
  "emit_event",
  "update_preferences",
  "update_default_models",
  "suggest_approval_rule",
  "diagnose",
  "feedback",
  "connect_agent",
  "respond_agent_connection",
  "message_agent",
] as const;

const USER_COMPUTER_TOOL_NAMES = [
  "user_computer_list",
  "user_computer_shell",
  "user_computer_observe",
  "user_computer_act",
] as const;

const userComputerToolNameSet: ReadonlySet<string> = new Set(USER_COMPUTER_TOOL_NAMES);

export function isUserComputerToolName(name: string): boolean {
  return userComputerToolNameSet.has(name);
}

/** Whether a bot's own Permissions allow it to reach the owner's computer. */
export function botAllowsUserComputer(disabledBuiltinTools?: readonly string[]): boolean {
  if (!disabledBuiltinTools?.length) return true;
  return !disabledBuiltinTools.includes("user_computer_shell");
}

/** Return `disabledBuiltinTools` with the bot's computer permission set to `allowed`. */
export function withBotUserComputer(
  disabledBuiltinTools: readonly string[] | undefined,
  allowed: boolean,
): string[] {
  const rest = (disabledBuiltinTools ?? []).filter((name) => !userComputerToolNameSet.has(name));
  return allowed ? rest : [...rest, ...USER_COMPUTER_TOOL_NAMES];
}

export const BuiltinToolNameSchema = z.enum(BUILTIN_TOOL_NAMES);
export type BuiltinToolName = z.infer<typeof BuiltinToolNameSchema>;

const builtinToolNameSet: ReadonlySet<string> = new Set(BUILTIN_TOOL_NAMES);
const TOOL_SLUG_PATTERN = /^[a-z0-9_]+$/;

/**
 * Retired built-in tool names that map onto a replacement tool. Kept in code so renaming or
 * merging a tool needs no database migration or rolling-deploy write-back shim.
 */
const RETIRED_TOOL_ALIASES: ReadonlyMap<string, string> = new Map([
  ["service_search", "service_call"],
  ["skill_create", "skill_manage"],
  ["skill_update", "skill_manage"],
  ["handoff_to_bot", "message_group"],
  ["post_to_group", "message_group"],
  ["list_fleet", "list_bots"],
]);

/** Retired names whose tool kept the same arguments, so stored calls can run as the new tool. */
const RENAMED_TOOLS: ReadonlySet<string> = new Set(["list_fleet"]);

/** Canonical current name for a retired tool name; current or unknown names pass through. */
export function canonicalBuiltinToolName(name: string): string {
  return RETIRED_TOOL_ALIASES.get(name) ?? name;
}

/** Current name for a stored call to a renamed tool; other names pass through. */
export function renamedBuiltinToolName(name: string): string {
  return RENAMED_TOOLS.has(name) ? canonicalBuiltinToolName(name) : name;
}

export function isBuiltinToolName(name: string): name is BuiltinToolName {
  return builtinToolNameSet.has(name);
}

/**
 * Normalizes a persisted disabled-tool list: trims, maps known retired aliases, deduplicates, and
 * preserves unknown valid slugs so rolling deploys never wipe settings written by a newer release.
 */
export function storedDisabledBuiltinTools(names: readonly string[] | undefined): string[] {
  if (!names) return [];
  const stored = new Set<string>();
  for (const raw of names) {
    const name = canonicalBuiltinToolName(raw.trim());
    if (name) stored.add(name);
  }
  return [...stored];
}

export function disabledBuiltinToolSet(names: readonly string[] | undefined): Set<string> {
  const disabled = new Set<string>();
  if (!names) return disabled;
  for (const raw of names) {
    const name = canonicalBuiltinToolName(raw.trim());
    // The archive opt-out still guards past notes without disabling current recall.
    if (name === "read_memory_archive" || isBuiltinToolName(name)) disabled.add(name);
  }
  return disabled;
}

/**
 * Preserves unknown slugs currently stored when a client saves a replacement list whose
 * `expected` baseline did not include them (such as Exact or an older rolling-deploy client).
 */
export function mergeDisabledBuiltinTools(
  next: readonly string[],
  existing: readonly string[] | undefined,
  expected: readonly string[] | undefined,
): string[] {
  if (!expected || !existing?.length) return storedDisabledBuiltinTools(next);
  const seen = new Set(storedDisabledBuiltinTools(expected));
  const preserved = existing.filter(
    (tool) =>
      !disabledBuiltinToolSet([tool]).size && !seen.has(canonicalBuiltinToolName(tool.trim())),
  );
  return storedDisabledBuiltinTools([...next, ...preserved]);
}

export const DisabledBuiltinToolsSchema = z
  .array(z.string().trim().min(1).max(64).regex(TOOL_SLUG_PATTERN, "Invalid built-in tool name"))
  .max(BUILTIN_TOOL_NAMES.length + 32)
  .transform((names) => storedDisabledBuiltinTools(names));
