const EXPLICIT_APPROVAL_BUILTIN_TOOLS = new Set([
  // Permanent: the owner sees the exact address before it is theirs for good.
  "claim_email_address",
  "respond_agent_connection",
  "set_child_instructions",
]);

/** Security-boundary changes cannot be auto-reviewed or permanently allowed. */
export function toolRequiresExplicitApproval(toolName: string): boolean {
  return EXPLICIT_APPROVAL_BUILTIN_TOOLS.has(toolName);
}

const MCP_CONTINUATION_RULE_NAME =
  /^(?:resume|installed\.resume(?:\.\d+)?|(?:installed\.)?installed__[^.]+__resume(?:\.\d+)?|(?:mcp\.)?mcp__[^.]+__resume(?:\.\d+)?)$/;

/** Standing rules store only names, including legacy names from approval cards. */
export function toolAllowsStandingApproval(toolName: string): boolean {
  const name = toolName.trim().toLowerCase();
  return !toolRequiresExplicitApproval(name) && !MCP_CONTINUATION_RULE_NAME.test(name);
}
