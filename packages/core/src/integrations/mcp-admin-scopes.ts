export const MCP_ACCESS_SCOPES = [
  "tasks",
  "manage:bots",
  "manage:skills",
  "manage:routines",
  "manage:memories",
  "manage:spaces",
] as const;

export type McpAccessScope = (typeof MCP_ACCESS_SCOPES)[number];

const SCOPE_SET: ReadonlySet<string> = new Set(MCP_ACCESS_SCOPES);

/**
 * Required least-privilege scope for each `/api/mcp` tool.
 * Keys with no explicit scopes default to `["tasks"]`.
 */
export const MCP_TOOL_REQUIRED_SCOPE: Readonly<Record<string, McpAccessScope>> = {
  list_bots: "tasks",
  create_task: "tasks",
  get_task: "tasks",
  send_task_message: "tasks",
  get_bot: "manage:bots",
  create_bot: "manage:bots",
  update_bot: "manage:bots",
  archive_bot: "manage:bots",
  list_skills: "manage:skills",
  get_skill: "manage:skills",
  upsert_skill: "manage:skills",
  delete_skill: "manage:skills",
  list_routines: "manage:routines",
  create_routine: "manage:routines",
  update_routine: "manage:routines",
  set_routine_active: "manage:routines",
  list_routine_runs: "manage:routines",
  list_memories: "manage:memories",
  write_memory: "manage:memories",
  update_memory: "manage:memories",
  delete_memory: "manage:memories",
  list_spaces: "manage:spaces",
  list_mcp_servers: "manage:spaces",
};

/**
 * Normalize stored or requested `/api/mcp` scopes.
 * Preserves least-privilege by defaulting empty/missing lists to `["tasks"]`
 * and dropping unrecognized scope strings.
 */
export function normalizeMcpAccessScopes(
  raw: readonly string[] | null | undefined,
): McpAccessScope[] {
  if (!raw || raw.length === 0) return ["tasks"];
  const unique = new Set<McpAccessScope>();
  for (const item of raw) {
    const trimmed = item.trim();
    if (SCOPE_SET.has(trimmed)) unique.add(trimmed as McpAccessScope);
  }
  return unique.size > 0 ? [...unique] : ["tasks"];
}

/**
 * Check whether an API key's scope set grants access to the named `/api/mcp` tool.
 * Unknown tools are denied by default.
 */
export function canUseMcpTool(
  scopes: readonly string[] | null | undefined,
  toolName: string,
): boolean {
  const required = MCP_TOOL_REQUIRED_SCOPE[toolName];
  if (!required) return false;
  return normalizeMcpAccessScopes(scopes).includes(required);
}
