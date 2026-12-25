import { ORPCError } from "@orpc/server";
import type { AgentImportErrorReason, AgentImportWarning } from "@rakazo/contracts";

/** Warnings that block a selection from being created. */
export const BLOCKING: ReadonlySet<AgentImportWarning> = new Set(["unsupported_command"]);

export function refused(
  code: "BAD_REQUEST" | "CONFLICT" | "NOT_FOUND" | "PRECONDITION_FAILED",
  reason: AgentImportErrorReason,
  message: string,
  botId?: string,
) {
  return new ORPCError(code, { message, data: botId ? { reason, botId } : { reason } });
}

/** In plan order; unknown or repeated ids are refused. */
export function selected<
  T extends { id: string; warnings?: AgentImportWarning[]; status?: { kind: string } },
>(items: T[], ids: string[]): T[] {
  const known = new Set(items.map((item) => item.id));
  const chosen = new Set(ids);
  if (chosen.size !== ids.length || ids.some((id) => !known.has(id))) {
    throw refused("BAD_REQUEST", "selection_mismatch", "The selection does not match the files.");
  }
  const picked = items.filter((item) => chosen.has(item.id));
  if (picked.some((item) => item.warnings?.some((warning) => BLOCKING.has(warning)))) {
    throw refused("BAD_REQUEST", "cannot_run_here", "That MCP server cannot run here.");
  }
  if (picked.some((item) => item.status?.kind === "unsupported")) {
    throw refused("BAD_REQUEST", "cannot_run_here", "That item cannot work here.");
  }
  return picked;
}
