/**
 * Risk profile of a built-in tool: what it changes, whether that change can be undone,
 * and whether it moves money or reaches external recipients.
 */
export type ToolEffect = "read" | "internal_write" | "outside_write";

export type ToolRiskProfile = {
  /** read: changes nothing. internal_write: Rakazo's own records. outside_write: leaves Rakazo. */
  effect: ToolEffect;
  /** The change can be reverted by the owner or an inverse call. */
  reversible: boolean;
  /** Moves money or spends capacity. */
  money: boolean;
  /** Sends to external people, so recipients determine the risk. */
  recipients: boolean;
};

const read: ToolRiskProfile = { effect: "read", reversible: true, money: false, recipients: false };
const own = (reversible: boolean): ToolRiskProfile => ({
  effect: "internal_write",
  reversible,
  money: false,
  recipients: false,
});
const outside = (reversible: boolean, recipients = false, money = false): ToolRiskProfile => ({
  effect: "outside_write",
  reversible,
  money,
  recipients,
});

/** Built-in tool risk profiles for deterministic approval classification. */
export const BUILTIN_TOOL_RISK: Readonly<Record<string, ToolRiskProfile>> = {
  // Read-only tools.
  list_secrets: read,
  recall_memory: read,
  scratchpad_list: read,
  skill_read: read,
  // Show or reply to the owner in their own thread.
  attach_file: own(true),
  render_plot: own(true),
  ask_user: own(true),
  message_user: own(true),
  end_call: own(true),
  // The owner's own pages, notes, and tickets.
  save_page: own(true),
  scratchpad_add: own(true),
  scratchpad_update: own(false),
  scratchpad_complete: own(true),
  scratchpad_remove: own(false),
  ticket_create: own(true),
  ticket_update: own(false),
  ticket_comment: own(true),
  // Memory and behavior that persist into later runs.
  save_memory: own(true),
  save_shared_memory: own(true),
  skill_create: own(true),
  skill_update: own(false),
  skill_delete: own(false),
  schedule_create: own(true),
  schedule_update: own(false),
  update_bot: own(false),
  archive_bot: own(false),
  // The owner's other bots.
  message_bot: own(true),
  handoff_to_bot: own(true),
  message_agent: own(true),
  // Actions that leave Rakazo.
  add_mcp_server: outside(true),
  connect_agent: outside(true),
  create_calendar_event: outside(true, true),
  send_email: outside(false, true),
  request_purchase: outside(false, false, true),
  paid_request: outside(false, false, true),
};

/** The profile of a built-in tool, or undefined for a tool that is not in the table. */
export function builtinToolRisk(toolName: string): ToolRiskProfile | undefined {
  return BUILTIN_TOOL_RISK[toolName];
}
