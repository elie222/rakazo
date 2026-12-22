import * as z from "zod";

/** Fleet management tools. Only list_fleet is read-only. */
export const FLEET_TOOL_NAMES = [
  "list_fleet",
  "create_group",
  "update_group",
  "organize_bot",
  "set_child_instructions",
  "set_child_bot_model",
  "create_child_routine",
] as const;

export const FLEET_WRITE_TOOL_NAMES = FLEET_TOOL_NAMES.filter(
  (name): name is Exclude<(typeof FLEET_TOOL_NAMES)[number], "list_fleet"> => name !== "list_fleet",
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
  "board_tickets",
  "ticket_get",
  "ticket_create",
  "ticket_update",
  "ticket_comment",
  "collections",
  "save_collection",
  "workspace_calendar",
  "schedule_create",
  "schedule_list",
  "schedule_events",
  "schedule_update",
  "schedule_cancel",
  "routine_items",
  "end_call",
  "call_user",
  "place_call",
  "read_phone_call",
  "skill_read",
  "skills_list",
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
  "handoff_to_bot",
  "post_to_group",
  "update_preferences",
  "suggest_approval_rule",
  "diagnose",
  "feedback",
  "connect_agent",
  "respond_agent_connection",
  "message_agent",
] as const;

export const BuiltinToolNameSchema = z.enum(BUILTIN_TOOL_NAMES);
export type BuiltinToolName = z.infer<typeof BuiltinToolNameSchema>;

const builtinToolNameSet: ReadonlySet<string> = new Set(BUILTIN_TOOL_NAMES);
const retiredTools = new Set(["service_search", "scratchpad_complete", "read_memory_archive"]);

/**
 * Names an earlier release saved for tools that are now one. They still arrive in stored settings
 * and in archives written before the merge, so they are read as the tool that replaced them.
 */
const RETIRED_TOOL_ALIASES: ReadonlyMap<string, string> = new Map([
  ["skill_create", "skill_manage"],
  ["skill_update", "skill_manage"],
]);

/** The current name for a saved tool name an older release wrote. Other names are unchanged. */
export function canonicalBuiltinToolName(name: string): string {
  return RETIRED_TOOL_ALIASES.get(name) ?? name;
}

/**
 * Tool names to store, with each retired name beside the tool that replaced it. The previous
 * release still running during a deploy knows only the retired names, and would otherwise turn
 * the tool back on. compat-shim(after v0.40.0)
 */
export function withRetiredBuiltinToolNames(names: readonly string[]): string[] {
  const stored = new Set(names);
  for (const [retired, current] of RETIRED_TOOL_ALIASES)
    if (stored.has(current)) stored.add(retired);
  return [...stored];
}

/** Saved tool names that may include ones an older release wrote, as current names. */
export function canonicalBuiltinToolNames(names: readonly string[]): string[] {
  return [...new Set(names.map((name) => canonicalBuiltinToolName(name.trim())))];
}

export function isBuiltinToolName(name: string): name is BuiltinToolName {
  return builtinToolNameSet.has(name);
}

export function disabledBuiltinToolSet(names: readonly string[] | undefined): Set<string> {
  const disabled = new Set<string>();
  if (!names) return disabled;
  for (const raw of names) {
    const name = canonicalBuiltinToolName(raw.trim());
    // Keep the old paid discovery opt-out through the remaining paid tool's setting.
    if (name === "service_search") disabled.add("service_call");
    // The archive opt-out still guards past notes without disabling current recall.
    else if (name === "read_memory_archive" || isBuiltinToolName(name)) disabled.add(name);
  }
  return disabled;
}

export const DisabledBuiltinToolsSchema = z.preprocess(
  (value) =>
    Array.isArray(value)
      ? value.map((name) =>
          typeof name === "string" ? canonicalBuiltinToolName(name.trim()) : name,
        )
      : value,
  z
    .array(z.string().trim().min(1).max(64))
    .max(BUILTIN_TOOL_NAMES.length + retiredTools.size)
    .superRefine((names, ctx) => {
      names.forEach((name, index) => {
        if (!retiredTools.has(name) && !isBuiltinToolName(name)) {
          ctx.addIssue({
            code: "custom",
            message: `Unknown built-in tool: ${name}`,
            path: [index],
          });
        }
      });
    })
    .transform((names) => [...disabledBuiltinToolSet(names)]),
);
