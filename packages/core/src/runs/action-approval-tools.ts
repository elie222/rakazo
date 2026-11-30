/**
 * Built-ins that only look, or only speak to the owner: free even when outside text started the
 * run. Anything else, new tools included, is gated there (see outsideRunToolRequiresApproval).
 */
export const OUTSIDE_RUN_SAFE_BUILTIN_TOOLS = new Set([
  "ask_user",
  "attach_file",
  "browser_snapshot",
  "cloud_agent_status",
  "computer_observe",
  "list_files",
  "user_computer_list",
  "list_fleet",
  "list_secrets",
  "message_user",
  "purchase_status",
  "react",
  "read_email",
  "read_file",
  "read_history",
  "recall_memory",
  "reflect_memory",
  "request_takeover",
  "run_subagent",
  "schedule_list",
  "scratchpad_list",
  "search_history",
  "show_cards",
  "show_status",
  "skill_read",
  "task_catalog",
  "web_fetch",
  "web_search",
]);
